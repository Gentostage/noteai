import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { ChatScope } from '../shared/chat'
import { db } from '../server/db'
import { chats, goalTargets } from '../server/db/schema'
import { applyPlan, listGoals, periodSummary, readGoal, readHome, readOverview, runQuery, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const timeZone = 'Europe/Moscow'
const now = new Date('2031-01-03T18:24:00Z')
const context = (date = now, scope?: ChatScope) =>
  ({ pool, timeZone, now: date, clientId: randomUUID(), source: 'Пробный план', scope })
const eur = (amount: string) => ({ amount, currency: 'EUR' })
const scope = async (sectionId: string | null) => {
  const [chat] = await db(pool).insert(chats).values({ sectionId, title: 'Проверка целей' }).returning()
  return { sectionId, chatId: chat!.id }
}

async function setup() {
  const { refs } = await applyPlan([
    { op: 'createSection', name: randomUUID(), ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Пункты', ref: 'points' },
    { op: 'addField', collectionId: '$points', name: 'Вид', type: 'text', ref: 'kind' },
    { op: 'addField', collectionId: '$points', name: 'Игнорировать', type: 'boolean', ref: 'ignorePoint' },
    { op: 'setExclusionField', collectionId: '$points', fieldId: '$ignorePoint' },
    { op: 'createRecord', collectionId: '$points', values: { $kind: 'Круг' }, ref: 'a' },
    { op: 'createRecord', collectionId: '$points', values: { $kind: 'Круг', $ignorePoint: true }, ref: 'b' },
    { op: 'createCollection', sectionId: '$section', name: 'Действия', ref: 'actions' },
    { op: 'addField', collectionId: '$actions', name: 'Дата', type: 'datetime', ref: 'date' },
    { op: 'addField', collectionId: '$actions', name: 'Название', type: 'text', ref: 'title' },
    { op: 'addField', collectionId: '$actions', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$actions', name: 'Откуда', type: 'link', targetCollectionId: '$points', ref: 'from' },
    { op: 'addField', collectionId: '$actions', name: 'Куда', type: 'link', targetCollectionId: '$points', ref: 'to' },
    { op: 'addField', collectionId: '$actions', name: 'Отметка', type: 'boolean', ref: 'marker' },
    { op: 'addField', collectionId: '$actions', name: 'Объём', type: 'decimal', unit: 'м', ref: 'length' },
    { op: 'setEvent', collectionId: '$actions', event: { dateFieldId: '$date', valueFieldId: '$amount',
      transfer: { fromFieldId: '$from', toFieldId: '$to' } } },
    { op: 'addComputedField', collectionId: '$points', name: 'Свод', computed: {
      sourceCollectionId: '$actions', linkFieldId: '$from', aggregate: 'sum', fieldId: '$amount',
      sinceLast: { dateFieldId: '$date', partitionFieldId: '$from', markerFieldId: '$marker', markerValue: true },
    } },
  ], context())
  const r = refs as Record<string, string>
  const count = { op: 'createGoal', name: 'Подходы', period: 'week', direction: 'atLeast', target: '2', ref: 'count',
    query: { collectionId: r.actions, aggregate: 'count' } }
  const total = { op: 'createGoal', name: 'Предел', period: 'month', direction: 'atMost', target: eur('100'), ref: 'total',
    query: { collectionId: r.actions, aggregate: 'sum', fieldId: r.amount, magnitude: true, filters: [
      { field: { fieldId: r.amount }, op: 'lt', value: '0' },
      { field: { via: r.from, fieldId: r.kind }, op: 'eq', value: 'Круг' },
    ] } }
  const record = (date: string, value: string, patch: Record<string, unknown> = {}) => ({
    op: 'createRecord', collectionId: r.actions, values: { [r.date!]: date, [r.amount!]: eur(value),
      [r.from!]: r.a, [r.title!]: 'Витраж', ...patch },
  })
  const list = (at = now) => listGoals({ ...context(at), sectionId: r.section })
  return { r, count, total, record, list }
}

it('считает меры одной таблицы, отделяет валюты, перемещения, отметки и будущие события. Список раскрывает те же строки', async () => {
  const { r, count, total, record, list } = await setup()
  const at = now.toISOString()
  const { refs } = await applyPlan([total, count,
    { ...record('2030-12-31T21:00:00Z', '-70.45'), ref: 'start' },
    { ...record(at, '-29.56'), ref: 'latest' },
    record('2030-12-31T20:59:59Z', '-38.35'),
    record('2031-01-03T18:24:00.001Z', '-8'),
    record(at, '-91', { [r.marker!]: true }),
    record(at, '-12', { [r.to!]: r.b }),
    record(at, '-13', { [r.from!]: r.b }),
    record(at, '-11', { [r.amount!]: { amount: '-11', currency: 'USD' } }),
    record(at, '30'),
    { ...record(at, '-17'), excludeFromTotals: true },
  ], context())
  const items = await list()
  expect(items).toMatchObject([
    { name: 'Предел', current: '100.01', remaining: '0', target: '100', over: '0.01', percent: 100, met: false, currency: 'EUR' },
    { name: 'Подходы', current: '5', remaining: '0', target: '2', met: true, range: { from: '2030-12-30' } },
  ])
  const detail = await readGoal({ goalId: refs.total }, context())
  expect(detail.goal).toEqual(items[0])
  expect(detail.history).toHaveLength(5)
  expect(detail.history.at(-2)).toMatchObject({ current: '38.35', target: '100' })
  expect(detail.records).toMatchObject([{ id: refs.latest, label: 'Витраж', value: '29.56' }, { id: refs.start, value: '70.45' }])
  expect(detail.nextChangeAt).toBe('2031-01-03T18:24:00.001Z')
  expect((await list(new Date(now.getTime() + 1)))[0]?.current).toBe('108.01')
  expect((await readHome(context())).sections.find(section => section.id === r.section)?.goals).toEqual(items)
  expect((await readOverview({ ...context(), sectionId: r.section })).goals).toEqual(items)
  const { sections } = await periodSummary({ period: 'month', sectionId: r.section }, context())
  expect(sections).toMatchObject([{ count: 4, previousCount: 0, goals: items, actions: [{
    current: { count: 4, sums: [
      { currency: 'EUR', sign: 'positive', amount: '30' }, { currency: 'EUR', sign: 'negative', amount: '-100.01' },
      { currency: 'USD', amount: '-11' },
    ] },
    previous: { count: 0, sums: [] },
  }] }])
})

it('применяет относительный отбор в истории на конец каждого прошедшего периода', async () => {
  const { r, count, record } = await setup()
  const { refs } = await applyPlan([
    { ...count, query: { ...count.query, filters: [
      { field: { fieldId: r.date }, op: 'inDateRange', value: { kind: 'thisMonth' } },
    ] } },
    record('2030-12-27T09:00:00Z', '1'),
    record('2030-12-30T09:00:00Z', '2'),
    record('2031-01-02T09:00:00Z', '3'),
  ], context())
  const detail = await readGoal({ goalId: refs.count }, context())
  expect(detail.history.slice(-2).map(p => p.current)).toEqual(['1', '1'])
  expect(detail.records).toHaveLength(1)
  const last = await periodSummary({ period: 'week', previous: true, sectionId: r.section }, context())
  expect(last.sections[0]!.goals[0]!.current).toBe(detail.history.at(-2)!.current)
})

it('сохраняет число по периодам и отменяет изменения без перезаписи других периодов', async () => {
  const { r, total, record } = await setup()
  const { refs } = await applyPlan([total, { ...record('2030-12-15T00:00:00Z', '-7.25'), ref: 'old' }], context())
  const goalId = refs.total!
  const history = async () => (await readGoal({ goalId }, context(new Date('2031-02-13T21:00:00Z')))).history
    .slice(-3).map(point => [point.current, point.target])
  const changed = await applyPlan([{ op: 'setGoalTarget', goalId, target: '120.10', expectedVersion: 1 }], context())
  const edit = await applyPlan([{ op: 'updateRecord', collectionId: r.actions, recordId: refs.old, values: { [r.amount!]: eur('-9.99') } }], context())
  const second = await applyPlan([{ op: 'setGoalTarget', goalId, target: eur('135') }], context(new Date('2031-02-07T08:30:00Z')))
  expect(await history()).toEqual([['9.99', '100'], ['0', '120.1'], ['0', '135']])
  await expect(undoGroup(changed.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await undoGroup(second.groupId, context())
  await undoGroup(edit.groupId, context())
  expect(await history()).toEqual([['7.25', '100'], ['0', '120.1'], ['0', '120.1']])
  expect(await db(pool).select().from(goalTargets).where(eq(goalTargets.goalId, goalId))).toHaveLength(2)
  await expect(applyPlan([{ op: 'setGoalTarget', goalId, target: { amount: '1', currency: 'USD' } }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
})

it('план возвращает только затронутые цели, в том числе при выходе из отбора, повтор возвращает прежний остаток', async () => {
  const { r, total, count, record } = await setup()
  const at = now.toISOString()
  const configured = await applyPlan([total, count], context())
  expect(configured.goals).toMatchObject([{ remaining: '100' }, { remaining: '2' }])
  const next = await applyPlan([record('2031-02-01T12:00:00Z', '-17')], context())
  expect(next.goals).toBeUndefined()
  const prior = await applyPlan([record(at, '5')], context())
  expect(prior.goals).toMatchObject([{ id: configured.refs.count, remaining: '1' }])
  const request = context()
  const commands = [{ ...record(at, '-25.15'), ref: 'a' }]
  const saved = await applyPlan(commands, request)
  expect(saved.goals).toMatchObject([{ current: '25.15', remaining: '74.85' }, { current: '2', met: true }])
  const edited = await applyPlan([{ op: 'updateRecord', collectionId: r.actions, recordId: saved.refs.a,
    values: { [r.amount!]: eur('8') } }], context())
  expect(edited.goals).toMatchObject([{ id: configured.refs.total, current: '0', remaining: '100' }])
  const deleted = await applyPlan([{ op: 'deleteRecord', collectionId: r.actions, recordId: saved.refs.a }], context())
  expect(deleted.goals).toMatchObject([{ id: configured.refs.count, current: '1', remaining: '1' }])
  expect(await applyPlan(commands, request)).toEqual(saved)
})

it('различает два местных часа при переводе времени, умеет заданный интервал, точные единицы и пустой период', async () => {
  const { r, record, count } = await setup()
  const during = { ...context(), timeZone: 'Europe/Berlin', now: new Date('2030-10-27T01:15:00Z') }
  await applyPlan([
    { ...count, period: 'day' },
    { ...count, name: 'Расстояние', ref: 'm', target: '9999999999999999999999.99', period: { from: '2030-10-27', to: '2030-10-27' },
      query: { collectionId: r.actions, aggregate: 'sum', fieldId: r.length } },
    record('2030-10-26T21:59:59Z', '3', { [r.length!]: '99' }),
    record('2030-10-27T00:50:00Z', '3', { [r.length!]: '0.01' }),
    record('2030-10-27T01:10:00Z', '3', { [r.length!]: '2.35' }),
    record('2030-10-27T01:16:00Z', '3', { [r.length!]: '4.30' }),
  ], during)
  expect(await listGoals({ ...during, sectionId: r.section })).toMatchObject([
    { current: '2', met: true }, { current: '2.36', unit: 'м', remaining: '9999999999999999999997.63' },
  ])
  expect(await listGoals({ ...during, sectionId: r.section, now: new Date('2030-10-27T23:00:00Z') }))
    .toMatchObject([{ current: '0', remaining: '2' }, { current: '6.66' }])
})

it('не допускает чтение и изменение чужой цели, включая вложенные поля, и разрешает настройки на Главной', async () => {
  const a = await setup()
  const b = await setup()
  const home = await scope(null)
  const local = await scope(a.r.section!)
  const other = await scope(b.r.section!)
  const created = await applyPlan([a.total], context(now, home))
  const goalId = created.refs.total!
  const denied = { code: 'SCOPE_VIOLATION' }
  expect(await listGoals(context(now, other))).toEqual([])
  await expect(listGoals({ ...context(now, other), sectionId: a.r.section })).rejects.toMatchObject(denied)
  await expect(readGoal({ goalId }, context(now, other))).rejects.toMatchObject(denied)
  await expect(applyPlan([a.count], context(now, other))).rejects.toMatchObject(denied)
  for (const bad of [
    { ...a.total.query, fieldId: b.r.amount },
    { ...a.count.query, filters: [{ field: { fieldId: b.r.kind, via: b.r.from }, op: 'eq', value: 'Круг' }] },
    { ...a.count.query, filters: [{ field: { fieldId: a.r.from }, op: 'in', value: [b.r.a] }] },
  ]) {
    for (const actor of [home, local]) {
      await expect(applyPlan([{ ...a.count, query: bad }], context(now, actor))).rejects.toMatchObject(denied)
    }
  }
  for (const cmd of [{ op: 'setGoalTarget', goalId, target: '13' }, { op: 'removeGoal', goalId }]) {
    await expect(applyPlan([cmd], context(now, other))).rejects.toMatchObject(denied)
  }
  await expect(undoGroup(created.groupId, context(now, other))).rejects.toMatchObject(denied)
  await applyPlan([{ op: 'setGoalTarget', goalId, target: '95' }], context(now, local))
  expect((await listGoals(context(now, local)))[0]?.target).toBe('95')
  await applyPlan([{ op: 'removeGoal', goalId }], context(now, home))
  expect(await a.list()).toEqual([])
})

it('защищает зависимости, в том числе через ссылку, восстановление и повтор команды', async () => {
  const { r, total, list } = await setup()
  const ctx = context()
  const saved = await applyPlan([total], ctx)
  expect(await applyPlan([total], ctx)).toEqual(saved)
  const goalId = saved.refs.total!
  const commands = [
    { op: 'archiveCollection', collectionId: r.actions }, { op: 'archiveCollection', collectionId: r.points },
    { op: 'archiveField', fieldId: r.amount }, { op: 'archiveField', fieldId: r.kind },
    { op: 'archiveField', fieldId: r.from }, { op: 'setEvent', collectionId: r.actions, event: null },
  ]
  for (const command of commands) await expect(applyPlan([command], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  const removed = await applyPlan([{ op: 'removeGoal', goalId }], context())
  expect(await list()).toHaveLength(0)
  await applyPlan([{ op: 'archiveField', fieldId: r.kind }], context())
  await expect(undoGroup(removed.groupId, context())).rejects.toBeInstanceOf(Error)
  expect(await list()).toHaveLength(0)
})

it('считает бессрочную цель через локальные ссылки и не создаёт строк при смене периода', async () => {
  const { refs, groupId } = await applyPlan([
    { op: 'createSection', name: 'Проверка данных', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Шкала', ref: 'c' },
    { op: 'addField', collectionId: '$c', type: 'choice', name: 'Тип', ref: 'type' },
    { op: 'addOption', fieldId: '$type', name: 'Готово', ref: 'ok' },
    { op: 'createGoal', name: 'Подборка', period: 'all', direction: 'atLeast', target: '1', ref: 'goal',
      query: { collectionId: '$c', aggregate: 'count', filters: [{ field: { fieldId: '$type' }, op: 'eq', value: '$ok' }] } },
    { op: 'createRecord', collectionId: '$c', values: { $type: '$ok' } },
  ], context())
  const result = await readGoal({ goalId: refs.goal }, context(new Date('2040-01-01T10:00:00Z')))
  expect(result.history).toHaveLength(1)
  expect(result.goal).toMatchObject({ current: '1', target: '1', met: true })
  expect(result.records).toHaveLength(1)
  expect((await runQuery({ collectionId: refs.c }, context())).rows).toHaveLength(1)
  await expect(applyPlan([{ op: 'archiveOption', optionId: refs.ok }], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  await undoGroup(groupId, context())
  await expect(readGoal({ goalId: refs.goal }, context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
})
