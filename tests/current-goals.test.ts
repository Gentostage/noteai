import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { Client } from 'pg'
import { expect, it, vi } from 'vitest'
import { db } from '../server/db'
import { chats, goals, goalTargets } from '../server/db/schema'
import { applyPlan, listGoals, periodSummary, readGoal, readHome, readOverview, undoGroup } from '../server/engine'
import { previewFormula } from '../server/engine/formula-preview'
import { goalStatus } from '../shared/goal-format'
import type { FormulaPreviewRequest } from '../shared/formula-preview'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const now = new Date('2031-11-30T21:15:00Z')
const context = (date = now) => ({
  pool, timeZone: 'Europe/Moscow', now: date, currency: 'RUB', source: 'Тест чисел', clientId: randomUUID(),
})
const usd = (amount: string) => ({ amount, currency: 'USD' })

async function fixture() {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: randomUUID(), ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Планы', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$t', fieldId: '$title' },
    { op: 'addField', collectionId: '$t', name: 'База', type: 'money', ref: 'x' },
    { op: 'addField', collectionId: '$t', name: 'Вычет', type: 'money', ref: 'y' },
    { op: 'addField', collectionId: '$t', name: 'Объём', type: 'decimal', unit: 'л', ref: 'n' },
    { op: 'setFormula', collectionId: '$t', name: 'Остаток', ref: 'diff',
      formula: { op: 'subtract', left: { op: 'field', fieldId: '$x' }, right: { op: 'field', fieldId: '$y' } } },
    { op: 'createRecord', collectionId: '$t', values: { $title: 'Альфа', $x: usd('32.51'), $y: usd('12.52'), $n: '8' }, ref: 'a' },
    { op: 'createRecord', collectionId: '$t', values: { $title: 'Бета', $x: usd('20.01'), $n: '12' }, ref: 'b' },
    { op: 'createRecord', collectionId: '$t', values: { $title: 'Гамма' }, ref: 'c' },
  ], context())
  const sectionId = r.s!
  const settings = { kind: 'current', period: 'all', name: 'К рубежу', direction: 'atLeast', target: '160' } as const
  const preview = (text: string | undefined, patch: Partial<NonNullable<FormulaPreviewRequest['goal']>> = {}) => previewFormula({
    sectionId, goal: { ...settings, ...patch }, document: text === undefined ? undefined : { text, refs: [] },
  }, context())
  const update = (values: object, recordId = r.a) => applyPlan([{ op: 'updateRecord', recordId, collectionId: r.t, values }], context())
  const list = (at = now) => listGoals({ sectionId, ...context(at) })
  return { r, preview, sectionId, update, list }
}

it('сравнивает несколько входов с вычисляемым числом, учитывает местный день, Новый год и разную длину месяцев', async () => {
  const { r, sectionId, preview, update, list } = await fixture()
  const result = await preview('Планы.Альфа.Остаток + Планы.Бета.База', { due: '2032-02-29' })
  expect(result.goal).toMatchObject({
    currency: 'USD', current: '40', remaining: '120', percent: 25, range: { daysLeft: 91 },
    pace: { period: 'month', amount: '40' },
  })
  expect(await list()).toHaveLength(0)
  const commands = [{ ...result.goalCommand!, ref: 'g' }]
  const ctx = context()
  const created = await applyPlan(commands, ctx)
  const goal = (await list())[0]!
  expect(created.goals).toEqual([goal])
  expect((await readHome(context())).sections.find(s => s.id === sectionId)?.goals).toEqual([goal])
  expect((await readOverview({ ...context(), sectionId })).goals).toEqual([goal])
  const detail = await readGoal({ goalId: created.refs.g }, context())
  expect(detail).toMatchObject({ goal, records: [], history: [], nextChangeAt: '2031-12-01T21:00:00.000Z' })
  const periods = await periodSummary({ period: 'month', sectionId }, context())
  expect(periods.sections.flatMap(s => s.goals)).toEqual([])
  expect(await list(new Date('2032-02-16T00:00Z'))).toMatchObject([{ pace: { period: 'week', amount: '60' } }])
  const [last] = await list(new Date('2032-02-29T20:59Z'))
  expect(last).not.toHaveProperty('pace')
  expect(last?.range.daysLeft).toBe(1)
  expect(goalStatus((await list(new Date('2032-02-29T21:00Z')))[0]!)).toContain('Срок прошёл. Сейчас не хватает 120')
  const change = await update({ [r.x!]: usd('152.51') })
  expect(change.goals).toMatchObject([{ current: '160', remaining: '0', met: true }])
  expect((await applyPlan(commands, ctx)).goals).toEqual([goal])
  expect(await list()).toHaveLength(1)
  await undoGroup(change.groupId, context())
  expect(await list()).toEqual([goal])
})

it('снижение начинается в транзакции, сохраняет начало при правке срока и меняет его с формулой. Отмена возвращает определение', async () => {
  const { r, sectionId, preview, update, list } = await fixture()
  const down = { direction: 'atMost', target: '0' } as const
  const pending = await preview('Планы.Альфа.Объём', down)
  expect(pending.goal).toMatchObject({ start: '8', current: '8', percent: 0 })
  await update({ [r.n!]: '10' })
  const { refs } = await applyPlan([{ ...pending.goalCommand!, ref: 'g' }], context())
  const goalId = refs.g!
  expect(await list()).toMatchObject([{ start: '10', current: '10', percent: 0 }])
  await update({ [r.n!]: '15' })
  expect(await list()).toMatchObject([{ start: '10', current: '15', percent: 0, remaining: '15' }])
  await update({ [r.n!]: '7.5' })
  const edit = { ...down, name: 'Сократить', due: '2031-11-30', goalId, expectedVersion: 1 }
  const first = await preview(undefined, edit)
  expect(first.goal).toMatchObject({ start: '10', percent: 25 })
  expect(first.goalWarning).toBeUndefined()
  await applyPlan([first.goalCommand], context())
  const previous = (await db(pool).select().from(goals).where(eq(goals.id, goalId)))[0]!
  const second = await preview('Планы.Бета.Объём', { ...edit, expectedVersion: 2, target: '2' })
  expect(second.goalWarning).toContain('заново')
  const ctx = context()
  const written = await applyPlan([second.goalCommand], ctx)
  expect(await list()).toMatchObject([{ start: '12', percent: 0, target: '2', version: 3 }])
  expect((await applyPlan([second.goalCommand], ctx)).groupId).toBe(written.groupId)
  await expect(applyPlan([second.goalCommand], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(preview(undefined, edit)).rejects.toMatchObject({ code: 'CONFLICT' })
  await undoGroup(written.groupId, context())
  expect(await db(pool).select().from(goals).where(eq(goals.id, goalId))).toEqual([{ ...previous, version: 4 }])
  expect(await db(pool).select().from(goalTargets).where(eq(goalTargets.goalId, goalId))).toHaveLength(1)
  await update({ [r.n!]: '-0.5' })
  expect(await list()).toMatchObject([{ current: '-0.5', over: '0.5', met: true, percent: 100 }])
  expect((await readOverview({ ...context(), sectionId })).goals).toEqual(await list())
})

it('пустое отличается от нуля, смешение валют не уничтожает другие цели. Проверяет раздел даже с Главной', async () => {
  const { r, preview, update, list, sectionId } = await fixture()
  expect((await preview('Планы.Гамма.Объём', { direction: 'atMost' })).problem?.message).toContain('исходное')
  const blank = await preview('Планы.Гамма.Объём')
  expect(blank.goal).toMatchObject({ current: null, remaining: null, met: false, percent: 0 })
  expect(goalStatus(blank.goal!)).toBe('Нет данных')
  const money = await preview('СУММ(Планы.База)', { name: 'Итог' })
  const other = await fixture()
  const [chat] = await db(pool).insert(chats).values({ sectionId, title: 'Права' }).returning()
  const scope = { chatId: chat!.id, sectionId }
  const foreign = { ...money.goalCommand, sectionId: other.sectionId }
  await expect(applyPlan([foreign], { ...context(), scope })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(applyPlan([foreign], context())).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(applyPlan([{ ...money.goalCommand, target: { amount: '1', currency: 'CAD' } }], context()))
    .rejects.toMatchObject({ code: 'MIXED_CURRENCIES' })
  await applyPlan([blank.goalCommand, money.goalCommand], context())
  await update({ [r.n!]: '0', [r.x!]: { amount: '1', currency: 'EUR' } }, r.c)
  expect(await list()).toMatchObject([{ current: '0' }, { current: null, error: 'Разные валюты' }])
  expect((await preview('СУММ(Планы.База)')).problem?.message).toMatch(/валют/)
})

it('на странице объединяет разные выбранные записи и суммы с отборами независимо от числа целей', async () => {
  const { sectionId, preview, list } = await fixture()
  async function add(count: number) {
    const commands = []
    for (let i = 0; i < count; i++) {
      const row = i % 2 ? 'Альфа' : 'Бета'
      const result = await preview(`Планы.${row}.Объём + СУММ(Планы.Объём; Объём > ${i})`, { name: `Число ${count}.${i}` })
      expect(result.problem).toBeUndefined()
      commands.push(result.goalCommand)
    }
    await applyPlan(commands, context())
  }
  async function measure() {
    const spy = vi.spyOn(Client.prototype, 'query')
    try {
      const page = await readOverview({ sectionId, ...context() })
      return { count: spy.mock.calls.length, values: page.goals?.map(g => g.current) }
    }
    finally { spy.mockRestore() }
  }
  await add(1)
  const one = await measure()
  await add(10)
  const many = await measure()
  expect(many.values).toEqual((await list()).map(g => g.current))
  expect(many.values).toHaveLength(11)
  expect(many.values?.at(-1)).toBe('20')
  expect(many.count).toBe(one.count)
})
