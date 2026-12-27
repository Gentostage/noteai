import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { ChatScope } from '../shared/chat'
import { createChat } from '../server/assistant/chat'
import { periodReport } from '../server/assistant/period-report'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan, changeEntries, periodSummary } from '../server/engine'
import { comparison } from '../server/engine/period-summary'
import { useTestChat, useTestDatabase } from './database'

const pool = useTestDatabase()
const chatId = useTestChat(pool)
const now = new Date('2031-01-03T08:30:00Z')
const timeZone = 'Europe/Moscow'
const context = (date = now, scope?: ChatScope) =>
  ({ pool, timeZone, now: date, clientId: randomUUID(), source: 'Пробный период', scope })

it('сравнивает равное местное время при смене смещения и в коротком месяце', () => {
  for (const [at, through] of [
    ['2027-03-15T13:40:00Z', '2027-03-08T14:40:00.000Z'],
    ['2027-11-08T14:40:00Z', '2027-11-01T13:40:00.000Z'],
  ] as const) {
    expect(comparison({ period: 'week' }, 'America/New_York', new Date(at)).previous.through).toBe(through)
  }
  expect(comparison({ period: 'month' }, timeZone, new Date('2032-03-31T12:05:00Z')).previous).toEqual({
    from: '2032-02-01', to: '2032-02-29', through: '2032-02-29T12:05:00.000Z',
  })
  expect(comparison({ period: 'year' }, timeZone, now).previous).toMatchObject({
    from: '2030-01-01', to: '2030-01-03', through: '2030-01-03T08:30:00.000Z',
  })
  expect(comparison({ period: 'week', on: '2030-12-24' }, timeZone, now)).toEqual({
    current: { from: '2030-12-23', to: '2030-12-29' }, previous: { from: '2030-12-16', to: '2030-12-22' },
  })
  expect(() => comparison({ period: 'day', on: '2031-01-04' }, timeZone, now)).toThrow('периода')
})

it('сравнивает только наступившую часть недели, учитывает обе границы и раздельные единицы', async () => {
  const values = [
    ['2030-12-22T20:59:59Z', '99'], ['2030-12-22T21:00:00Z', '1.23'],
    ['2030-12-27T08:30:00Z', '2.03'], ['2030-12-27T08:30:00.001Z', '33'],
    ['2030-12-29T20:59:59Z', '7'], ['2030-12-29T21:00:00Z', '1.25'],
    ['2031-01-03T08:30:00Z', '2.74'], ['2031-01-03T08:30:00.001Z', '8'],
  ]
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Печать', ref: 'a' },
    { op: 'createCollection', sectionId: '$a', name: 'Подготовка', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Начало', type: 'datetime', ref: 'at' },
    { op: 'addField', collectionId: '$c', name: 'Длина', type: 'decimal', unit: 'м', ref: 'length' },
    { op: 'addField', collectionId: '$c', name: 'Продолжительность', type: 'integer', unit: 'мин', ref: 'duration' },
    { op: 'setEvent', collectionId: '$c', event: { dateFieldId: '$at' } },
    ...values.map(([at, length]) => ({
      op: 'createRecord', collectionId: '$c', values: { $at: at, $length: length, $duration: 7 },
    })),
    { op: 'createCollection', sectionId: '$a', name: 'Партии', ref: 'd' },
    { op: 'addField', collectionId: '$d', name: 'День', type: 'date', ref: 'day' },
    { op: 'setEvent', collectionId: '$d', event: { dateFieldId: '$day' } },
    ...['2030-12-27', '2030-12-28', '2030-12-29', '2031-01-04'].map(date =>
      ({ op: 'createRecord', collectionId: '$d', values: { $day: date } })),
  ], context())
  const report = await periodSummary({ period: 'week', sectionId: refs.a }, context())
  expect(report.current).toEqual({ from: '2030-12-30', to: '2031-01-03', through: now.toISOString() })
  expect(report.previous).toMatchObject({ from: '2030-12-23', to: '2030-12-27' })
  expect(report.sections).toMatchObject([{ count: 2, previousCount: 3 }])
  const action = report.sections[0]!.actions.find(a => a.collectionId === refs.c)!
  expect(action.current).toMatchObject({ count: 2, sums: [{ amount: '3.99', unit: 'м' }, { amount: '14', unit: 'мин' }] })
  expect(action.previous).toMatchObject({ count: 2, sums: [{ amount: '3.26', unit: 'м' }, { amount: '14', unit: 'мин' }] })
  expect(report.upcoming.map(i => i.date)).toEqual(['2031-01-03T08:30:00.001000Z', '2031-01-04'])
  const last = await periodSummary({ period: 'week', previous: true, sectionId: refs.a }, context())
  expect(last.sections).toMatchObject([{ count: 7, previousCount: 1 }])
  expect(periodReport(report, timeZone)[0]?.rows).toContainEqual({ label: 'Длина', value: '3,99 м, было 3,26' })
})

it('прошедшие сутки включают обе местные полночи при переводе часов и последнюю микросекунду дня', async () => {
  const ctx = { ...context(new Date('2025-11-03T08:45:00Z')), timeZone: 'America/Havana' }
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Площадка', ref: 'a' },
    { op: 'createCollection', sectionId: '$a', name: 'Замеры', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Время', type: 'datetime', ref: 'at' },
    { op: 'setEvent', collectionId: '$c', event: { dateFieldId: '$at' } },
    { op: 'createGoal', name: 'За сутки', period: 'day', target: 3, direction: 'atLeast',
      query: { collectionId: '$c', aggregate: 'count' } },
    ...['2025-11-02T03:59:59Z', '2025-11-02T04:30:00Z', '2025-11-02T05:30:00Z',
      '2025-11-03T04:59:59.999999Z', '2025-11-03T05:00:00Z'].map(at =>
      ({ op: 'createRecord', collectionId: '$c', values: { $at: at } })),
  ], ctx)
  const summary = await periodSummary({ period: 'day', previous: true, sectionId: refs.a }, ctx)
  expect(summary.sections).toMatchObject([{ count: 3, previousCount: 1, goals: [{ current: '3', met: true }] }])
})

it('учитывает время выполнения даже без срока, срок открытого дела и метку раздела. Общий чат видит всё', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Набор', ref: 'a' }, { op: 'createSection', name: 'Вёрстка', ref: 'b' },
  ], context())
  const [chat] = await db(pool).insert(chats).values({ sectionId: refs.a, title: 'Проверка итогов' }).returning()
  const scope = { chatId: chat!.id, sectionId: refs.a! }
  await changeEntries([{ op: 'create', labelSectionId: refs.a, title: 'Предыдущее', done: true }], context(new Date('2031-01-02T08:30:00Z')))
  await changeEntries([{ op: 'create', labelSectionId: refs.a, title: 'Позже', done: true }], context(new Date('2031-01-02T08:30:01Z')))
  await changeEntries([
    { op: 'create', labelSectionId: refs.a, title: 'Сверить текст', done: true },
    { op: 'create', labelSectionId: refs.a, title: 'Открытый срок', done: false, startAt: '2031-01-03T11:29:00+03:00' },
    { op: 'create', labelSectionId: refs.a, title: 'Закончить', done: false, startDate: '2031-01-04' },
    { op: 'create', labelSectionId: refs.b, title: 'Чужой срок', done: false, startDate: '2030-12-28' },
    { op: 'create', labelSectionId: refs.b, title: 'Чужое дело', done: true },
    { op: 'create', title: 'Общее', done: false, startDate: '2031-01-05' },
  ], context())
  const report = await periodSummary({ period: 'day' }, context(now, scope))
  expect(report.sections).toEqual([{ name: 'Набор', sectionId: refs.a, count: 0, previousCount: 0, actions: [], goals: [] }])
  expect(report.planner).toMatchObject({ done: 1, previousDone: 1, overdueCount: 1, overdue: [{ label: 'Открытый срок' }] })
  expect(report.upcoming).toMatchObject([{ label: 'Закончить' }])
  expect(JSON.stringify(report)).not.toMatch(/Вёрстка|Общее|Чуж/)
  await expect(periodSummary({ period: 'day', sectionId: refs.b }, context(now, scope))).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  const common = await periodSummary({ period: 'day' }, context(now, { chatId, sectionId: null }))
  expect(common.planner).toMatchObject({ done: 2, previousDone: 1, overdueCount: 2 })
  expect(common.upcoming).toContainEqual(expect.objectContaining({ label: 'Общее' }))
})

it('возвращает в ленту ровно снимок показанных итогов без полного ответа инструмента', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Проверки', ref: 'a' },
    { op: 'createCollection', sectionId: '$a', name: 'Запуски', ref: 'c' },
    { op: 'addField', collectionId: '$c', type: 'date', name: 'День', ref: 'day' },
    { op: 'setEvent', collectionId: '$c', event: { dateFieldId: '$day' } },
    { op: 'createRecord', collectionId: '$c', values: { $day: '2031-01-03' } },
  ], context())
  const chat = createChat({ pool, timeZone, now, provider: {
    start: () => ({ step: async ({ results }) => results.length
      ? { calls: [], reply: { kind: 'answer', text: 'За сегодня один запуск.' } }
      : { calls: [{ id: 'check', name: 'periodSummary', arguments: JSON.stringify({ period: 'day', sectionId: refs.a }) }] } }),
  } })
  try {
    await chat.send({ clientId: randomUUID(), chatId, text: 'Что за день?' })
    await chat.idle()
    await applyPlan([{ op: 'createRecord', collectionId: refs.c, values: { [refs.day!]: '2031-01-03' } }], context())
    const { items } = await chat.list({ chatId })
    const answer = items.at(-1)!
    expect(answer.status).toBe('done')
    expect(answer.steps).toEqual([{ ok: true, label: 'Подвёл итоги периода',
      report: [{ heading: 'Проверки', rows: [{ label: 'Запуски', value: '1, было 0' }] }] }])
    expect(JSON.stringify(answer.steps)).not.toContain(refs.c)
  }
  finally { await chat.close() }
})
