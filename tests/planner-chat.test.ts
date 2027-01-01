import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, expect, it, vi } from 'vitest'
import { createChat, type Chat } from '../server/assistant/chat'
import { messagePage } from '../server/assistant/feed'
import type { ModelInput, ModelProvider, ModelReply } from '../server/assistant/provider'
import { areaSpecs, specs } from '../server/assistant/tools'
import { db } from '../server/db'
import { messages } from '../server/db/schema'
import { applyPlan, changeEntries, describeCatalog, findEntries, readEntry, readReminders } from '../server/engine'
import type { PeriodSummary } from '../server/engine/period-summary'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const timeZone = 'Asia/Tokyo'
const now = new Date('2032-03-30T17:15:00Z')
const context = () => ({ pool, timeZone, now, source: 'Тест ежедневника', clientId: randomUUID() })
let chat: Chat
afterEach(async () => { await chat?.close() })

const call = (name: string, input: unknown) => ({ calls: [{ id: randomUUID(), name, arguments: JSON.stringify(input) }] })
const finish = (kind: ModelReply['kind'], text: string) => ({ reply: { kind, text }, calls: [] })
function start(start: ModelProvider['start']) {
  chat = createChat({ pool, timeZone, now, provider: { start } })
}

async function send(sectionId: string | null, text: string) {
  const request = await chat.send({ clientId: randomUUID(), text, sectionId })
  await chat.idle()
  const page = await messagePage(pool, { chatId: request.chatId, limit: 1 }, timeZone)
  return page.items.find(row => row.replyTo === request.id)!
}

it('с Главной пишет сразу, обрабатывает повтор команды один раз и отменяет только записи своего сообщения', async () => {
  const commands = [
    { op: 'create', title: 'Встреча кураторов', startDate: '2032-04-01', ref: 'a' },
    { op: 'create', parentId: '$a', title: 'Подготовить вопросы', done: false },
  ]
  const outputs: { groupId: string, alreadyApplied?: boolean, refs: Record<string, string> }[] = []
  start(input => ({ async step({ results }) {
    if (input.history.at(-1)?.content === 'Отмени') return results.length ? finish('saved', 'Отменил.') : call('undo', {})
    if (results.length) outputs.push(JSON.parse(results[0]!.output))
    if (outputs.length < 2) return call('changeEntries', { commands })
    return finish('saved', 'Добавил встречу и дело.')
  } }))
  const reply = await send(null, 'Запиши встречу кураторов на завтра и дело внутри')
  expect(reply).toMatchObject({ status: 'done', outcome: { label: 'Добавлено 2 записи в ежедневнике' }, undo: 'available' })
  expect(reply.proposal).toBeUndefined()
  expect(outputs[1]).toMatchObject({ alreadyApplied: true, groupId: outputs[0]!.groupId })
  expect((await findEntries({ query: 'кураторов' }, context())).items.map(row => row.id)).toEqual([outputs[0]!.refs.a])
  expect(await send(null, 'Отмени')).toMatchObject({ status: 'done', outcome: { label: 'Отменено' } })
  expect((await findEntries({ query: 'кураторов' }, context())).items).toEqual([])
})

it('с Главной сохраняет разовый список с галочками и дело на дату без срока удаления', async () => {
  const list = 'Взять скрепки, бумагу, конверты'
  const instructions: string[] = []
  start((input) => {
    instructions.push(input.instructions)
    const quick = input.history.at(-1)?.content === list
    const command = quick
      ? { op: 'create', quick: true, body: 'Скрепки\nБумага\nКонверты' }
      : { op: 'create', quick: false, title: 'Проверить крепления', startDate: '2032-04-01', done: false }
    return { async step({ results }) {
      return results.length ? finish('saved', quick ? 'Список сохранён.' : 'Напомню завтра в 9:00, пока NoteAI открыт.')
        : call('changeEntries', { commands: [command] })
    } }
  })
  expect((await send(null, list)).status).toBe('done')
  const reply = await send(null, 'Напомни завтра проверить крепления, сохрани запись без срока удаления')
  expect(reply).toMatchObject({ status: 'done', steps: [{ ok: true }], outcome: { label: 'Добавлена 1 запись в ежедневнике' } })
  expect(instructions[0]).toContain('quick:true')
  expect(instructions[1]).toContain('один create с quick:false, без keep')
  expect((await findEntries({ list: 'quick', query: 'Скрепки' }, context())).items).toMatchObject([
    { checkedLines: [], lineCount: 3, expiresAt: expect.any(String) },
  ])
  expect((await findEntries({ list: 'tree', query: 'крепления' }, context())).items).toMatchObject([
    { startDate: '2032-04-01', done: false, expiresAt: null, version: 1 },
  ])
})

it('«напомни через 10 минут» приходит к началу, в том числе если модель оставила обычный срок', async () => {
  const { planner } = await describeCatalog({ pool })
  const prompts: string[] = []
  start(input => {
    prompts.push(input.instructions)
    const explicit = prompts.length === 1
    const command = {
      op: 'create', title: explicit ? 'Открыть зал' : 'Включить свет',
      startAt: '2032-03-31T02:25', ...(explicit && { reminder: 'start' }),
    }
    return { async step({ results }) {
      return results.length ? finish('saved', 'Напомню через 10 минут, пока NoteAI открыт.') : call('changeEntries', { commands: [command] })
    } }
  })
  expect((await send(null, 'Напомни через 10 минут открыть зал')).status).toBe('done')
  expect((await send(planner!.id, 'Напомни через 10 минут включить свет')).status).toBe('done')
  for (const prompt of prompts) expect(prompt).toMatch(/≤15 мин.*reminder:start/)
  const when = new Date(now.getTime() + 10 * 60_000)
  expect(await readReminders(context())).toMatchObject({ items: [], nextAt: when.toISOString() })
  const { items } = await readReminders({ ...context(), now: when })
  expect(items.map(item => [item.title, item.dueAt])).toEqual([['Открыть зал', when.toISOString()], ['Включить свет', when.toISOString()]])
})

it('если срок прошёл, пока чат готовил команду, границей остаётся момент записи', async () => {
  const written = new Date(now.getTime() + 40_000)
  vi.setSystemTime(now)
  try {
    chat = createChat({ pool, timeZone, provider: { start: () => ({ async step({ results }) {
      if (results.length) return finish('saved', 'Записал встречу.')
      vi.setSystemTime(written)
      return call('changeEntries', { commands: [{
        op: 'create', title: 'Выбрать обложку', startAt: '2032-03-31T02:30:20',
      }] })
    } }) } })
    expect((await send(null, 'Запиши встречу, чтобы выбрать обложку')).status).toBe('done')
    const read = (at: Date) => readReminders({ pool, timeZone, now: at })
    const start = new Date('2032-03-30T17:30:20Z')
    const item = { title: 'Выбрать обложку' }
    expect((await read(written)).items).not.toContainEqual(expect.objectContaining(item))
    expect((await read(start)).items).toContainEqual(expect.objectContaining({ ...item, dueAt: start.toISOString() }))
  }
  finally { vi.useRealTimers() }
})

it('сокращает контекст и отклоняет незаявленные инструменты ежедневника на сервере', async () => {
  const { planner } = await describeCatalog({ pool })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Миниатюры', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Скрытая таблица', ref: 'c' },
  ], context())
  const inputs: ModelInput[] = []
  const errors: string[] = []
  start((input) => {
    inputs.push(input)
    return { async step({ results }) {
      if (results.length) errors.push(JSON.parse(results[0]!.output).error.code)
      return call('applyPlan', { commands: [{ op: 'createCollection', sectionId: refs.s, name: 'Примеры' }] })
    } }
  })
  const reply = await send(planner!.id, 'Создай таблицу')
  expect(reply.status).toBe('error')
  expect(errors.length).toBeGreaterThan(0)
  expect(errors.every(code => code === 'SCOPE_VIOLATION')).toBe(true)
  expect(inputs[0]!.tools).toEqual(areaSpecs.planner)
  expect(areaSpecs.planner.map(t => t.name).sort()).toEqual([
    'changeEntries', 'findEntries', 'periodSummary', 'readEntry', 'readHelp', 'readNote', 'saveNote', 'searchNotes', 'suggestRule', 'undo',
  ])
  expect(JSON.stringify(areaSpecs.planner).length).toBeLessThan(JSON.stringify(specs).length / 2)
  expect(inputs[0]!.data).not.toContain('Скрытая таблица')
  expect(inputs[0]!.data).toContain('Миниатюры')
  expect((await describeCatalog({ pool })).collections.filter(c => c.sectionId === refs.s)).toHaveLength(1)
})

it('чат ежедневника подводит итоги своих дел без доступа к таблицам и целям раздела даже по ID', async () => {
  const { planner } = await describeCatalog({ pool })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Проект', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Замеры', ref: 'c' },
    { op: 'addField', collectionId: '$c', type: 'date', name: 'День', ref: 'date' },
    { op: 'setEvent', collectionId: '$c', event: { dateFieldId: '$date' } },
    { op: 'createGoal', name: 'Результаты', query: { collectionId: '$c', aggregate: 'count' },
      direction: 'atLeast', period: 'day', target: 2 },
    { op: 'createRecord', collectionId: '$c', values: { $date: '2032-04-01' } },
  ], context())
  await changeEntries([
    { op: 'create', title: 'Проверить', done: true, labelSectionId: refs.s },
    { op: 'create', title: 'Сверить список', startDate: '2032-04-01', done: false },
  ], context())
  const outputs: unknown[] = []
  start(() => ({ async step({ results }) {
    if (results[0]) outputs.push(JSON.parse(results[0].output))
    if (!outputs.length) return call('periodSummary', { period: 'day', sectionId: refs.s })
    if (outputs.length === 1) return call('periodSummary', { period: 'day' })
    return finish('answer', 'Одно дело выполнено.')
  } }))
  const reply = await send(planner!.id, 'Как прошёл день?')
  expect(reply.status).toBe('done')
  expect(outputs).toMatchObject([
    { error: { code: 'SCOPE_VIOLATION' } },
    { sections: [], planner: { done: 1 }, upcoming: expect.arrayContaining([expect.objectContaining({ label: 'Сверить список' })]) },
  ])
  expect((outputs[1] as PeriodSummary).upcoming.every(item => item.sectionId === planner!.id)).toBe(true)
  expect(JSON.stringify(outputs)).not.toMatch(/Результаты|Замеры/)
})

it('обрабатывает время приложения и дополнение через поиск, не складирует текст в шагах чата', async () => {
  const { planner } = await describeCatalog({ pool })
  const cmd = await changeEntries([{ op: 'create', title: 'Номер павильона', body: 'Вспомогательный ориентир', quick: true }], context())
  const seen: string[] = []
  const outputs: unknown[] = []
  start((input) => {
    seen.push(input.data)
    return { async step({ results }) {
      if (results[0]) outputs.push(JSON.parse(results[0].output))
      switch (outputs.length) {
        case 0: return call('findEntries', { query: 'павильон' })
        case 1: return call('readEntry', { id: cmd.entries[0]!.id })
        case 2: return call('changeEntries', { commands: [{
          op: 'update', id: cmd.entries[0]!.id, expectedVersion: 1, append: 'Правая дверь', startAt: '2032-04-01T10:00', reminder: 'start',
        }] })
        default: return finish('saved', 'Обновил запись. Напомню завтра в 10:00, пока NoteAI открыт.')
      }
    } }
  })
  const reply = await send(planner!.id, 'К заметке про павильон добавь «Правая дверь», напомни завтра в 10')
  expect(reply.status).toBe('done')
  expect(seen[0]).toContain('31 марта 2032')
  expect(outputs[0]).toMatchObject({ items: [{ id: cmd.entries[0]!.id }] })
  expect(outputs[1]).toMatchObject({ entry: { body: 'Вспомогательный ориентир' } })
  const detail = await readEntry(cmd.entries[0]!.id, context())
  expect(detail.entry).toMatchObject({ body: 'Вспомогательный ориентир\nПравая дверь', startAt: '2032-04-01T01:00:00.000Z', reminder: 'start' })
  const [stored] = await db(pool).select().from(messages).where(eq(messages.id, reply.id))
  expect(JSON.stringify(stored!.steps)).not.toContain('Вспомогательный ориентир')
})

it('вне границ спрашивает о продлении и не выполняет следующую команду до отдельного согласия', async () => {
  const { planner } = await describeCatalog({ pool })
  const { refs } = await changeEntries([
    { op: 'create', ref: 'a', title: 'Пробный показ', startAt: '2032-04-02T10:00', durationMinutes: 120 },
  ], context())
  const parentId = refs.a!
  const child = { op: 'create', title: 'Обсуждение', parentId, startAt: '2032-04-02T11:30', durationMinutes: 60 }
  const extend = { op: 'update', id: parentId, expectedVersion: 1, extendMinutes: 30 }
  let steps = 0
  start(input => ({ async step({ results }) {
    steps++
    if (input.history.at(-1)?.content === 'Да') {
      return results.length ? finish('saved', 'Продлил показ и добавил обсуждение.') : call('changeEntries', { commands: [extend, child] })
    }
    return { calls: [...call('changeEntries', { commands: [child] }).calls, ...call('changeEntries', { commands: [extend] }).calls] }
  } }))
  const request = await chat.send({ clientId: randomUUID(), sectionId: planner!.id, text: 'В показ добавь обсуждение с 11:30 до 12:30' })
  await chat.idle()
  const [answer] = await db(pool).select().from(messages).where(eq(messages.replyTo, request.id))
  expect(answer).toMatchObject({ status: 'done', resultKind: 'clarification', text: expect.stringContaining('Продлить «Пробный показ» до 12:30?') })
  expect(steps).toBe(1)
  expect((await readEntry(parentId, context())).entry).toMatchObject({ childCount: 0, version: 1 })
  await chat.send({ clientId: randomUUID(), chatId: request.chatId, sectionId: planner!.id, text: 'Да' })
  await chat.idle()
  const saved = await readEntry(parentId, context())
  expect(saved.entry).toMatchObject({ childCount: 1, endAt: '2032-04-02T03:30:00.000Z' })
  expect(saved.children[0]).toMatchObject({ startAt: '2032-04-02T02:30:00.000Z', endAt: saved.entry.endAt })
})
