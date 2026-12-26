import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import { catScenario } from '../scripts/eval-cat'
import { DialogueInvariantError, evalTimeZone, type DialogueTurn } from '../scripts/eval-dialogues'
import { db } from '../server/db'
import { chats, messages } from '../server/db/schema'
import { applyPlan, runQuery, saveChart } from '../server/engine'
import { withTemporaryDatabase } from './temp-db'

async function dialogueTurns(pool: Pool, sentAt = new Date('2026-12-24T21:15:00Z')) {
  const chatId = randomUUID()
  await db(pool).insert(chats).values({ id: chatId, title: 'Уход за котом' })
  const turns = catScenario.phrases.map((): DialogueTurn => ({ messageId: randomUUID(), sentAt, steps: [] }))
  await db(pool).insert(messages).values(turns.map((turn, index) => ({
    chatId, id: turn.messageId, createdAt: turn.sentAt, clientId: randomUUID(),
    role: 'user' as const, status: 'done' as const, text: catScenario.phrases[index]!,
  })))
  return turns
}

function context(pool: Pool, turn: DialogueTurn) {
  return { pool, timeZone: evalTimeZone, messageId: turn.messageId, source: 'Тест ухода за котом', clientId: randomUUID() }
}

async function makeCalendar(pool: Pool, turn: DialogueTurn, split = false) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Дом', ref: 'home' },
    { op: 'createCollection', sectionId: '$home', name: 'Календарь', ref: 'calendar' },
    { op: 'addField', collectionId: '$calendar', name: 'Начало', type: split ? 'date' : 'datetime', ref: 'start' },
    { op: 'addField', collectionId: '$calendar', name: 'Повод', type: 'text', ref: 'occasion' },
    ...(split ? [{ op: 'addField', collectionId: '$calendar', name: 'По часам', type: 'text', ref: 'clock' }] : []),
  ], context(pool, turn))
  return refs
}

it.each(['field', 'collection'])('проверяет все восемь фраз на PostgreSQL с переименованием %s', async (kind) => {
  await withTemporaryDatabase(async (pool) => {
    const turns = await dialogueTurns(pool)
    const verify = (index: number) => catScenario.verify(pool, index, turns.slice(0, index + 1), vi.fn())
    const calendar = await makeCalendar(pool, turns[0]!)
    const { refs } = await applyPlan([
      { op: 'createCollection', sectionId: calendar.home, name: 'Замеры и кормления', ref: 'log' },
      { op: 'addField', collectionId: '$log', name: 'День', type: 'date', ref: 'day' },
      { op: 'addField', collectionId: '$log', name: 'Масса питомца', type: 'decimal', unit: 'кг', ref: 'mass' },
      { op: 'addField', collectionId: '$log', name: 'Выдано', type: 'integer', unit: 'г', ref: 'ration' },
    ], context(pool, turns[0]!))
    await verify(0)

    const { refs: entries } = await applyPlan([{
      op: 'createRecord', collectionId: refs.log, ref: 'current',
      values: { [refs.day!]: '2026-12-25', [refs.mass!]: '4.2', [refs.ration!]: 60 },
    }], context(pool, turns[1]!))
    await verify(1)

    await applyPlan([{
      op: 'createRecord', collectionId: refs.log, values: { [refs.day!]: '2026-12-18', [refs.mass!]: '4.5' },
    }], context(pool, turns[2]!))
    await verify(2)

    await applyPlan([
      { op: 'addField', collectionId: refs.log, name: 'Рацион', type: 'choice', ref: 'food' },
      { op: 'addOption', fieldId: '$food', name: 'Сухой рацион', ref: 'dry' },
      { op: 'addOption', fieldId: '$food', name: 'Влажные консервы' },
      { op: 'updateRecord', collectionId: refs.log, recordId: entries.current, values: { $food: '$dry' } },
    ], context(pool, turns[3]!))
    await verify(3)

    await applyPlan([{
      op: 'createRecord', collectionId: calendar.calendar,
      values: { [calendar.start!]: '2026-12-29T12:00:00Z', [calendar.occasion!]: 'Приём у ветеринара' },
    }], context(pool, turns[4]!))
    await verify(4)

    await saveChart({
      sectionId: calendar.home, type: 'line', title: 'Динамика',
      query: {
        collectionId: refs.log,
        select: [{ key: 'when', field: { fieldId: refs.day } }, { key: 'mass', field: { fieldId: refs.mass } }],
      },
    }, context(pool, turns[5]!))
    await verify(5)

    await applyPlan([kind === 'field'
      ? { op: 'renameField', fieldId: refs.ration, name: 'Порция' }
      : { op: 'renameCollection', collectionId: refs.log, name: 'Порции и замеры' },
    ], context(pool, turns[6]!))
    await verify(6)

    const result = await runQuery({
      collectionId: refs.log, aggregates: [{ key: 'value', field: { fieldId: refs.mass }, op: 'avg' }],
    }, { pool, timeZone: evalTimeZone })
    turns[7]!.steps = [{ name: 'runQuery', ok: true, result }]
    await verify(7)
  })
})

it('принимает дату и время в отдельных полях и ближайший декабрь после границы года', async () => {
  await withTemporaryDatabase(async (pool) => {
    const turns = await dialogueTurns(pool, new Date('2026-12-31T12:00:00Z'))
    const refs = await makeCalendar(pool, turns[0]!, true)
    await applyPlan([{
      op: 'createRecord', collectionId: refs.calendar,
      values: { [refs.start!]: '2027-12-29', [refs.occasion!]: 'Ветеринарный осмотр', [refs.clock!]: '15:00' },
    }], context(pool, turns[4]!))

    const note = vi.fn()
    await catScenario.verify(pool, 4, turns.slice(0, 5), note)
    expect(note).toHaveBeenCalledWith('Визит 29 декабря в 15:00 зафиксирован в журнале этого сообщения.')
  })
})

it.each([
  { name: 'визит записан другим сообщением', turnIndex: 3, start: '2026-12-29T12:00:00Z' },
  { name: '15:00 UTC вместо 15:00 в часовом поясе пользователя', turnIndex: 4, start: '2026-12-29T15:00:00Z' },
])('отклоняет результат, если $name', async ({ turnIndex, start }) => {
  await withTemporaryDatabase(async (pool) => {
    const turns = await dialogueTurns(pool)
    const refs = await makeCalendar(pool, turns[0]!)
    await applyPlan([{
      op: 'createRecord', collectionId: refs.calendar,
      values: { [refs.start!]: start, [refs.occasion!]: 'Приём у ветеринара' },
    }], context(pool, turns[turnIndex]!))

    await expect(catScenario.verify(pool, 4, turns.slice(0, 5), vi.fn())).rejects.toThrow(DialogueInvariantError)
  })
})
