import { randomUUID } from 'node:crypto'
import { beforeAll, expect, it } from 'vitest'
import { journalPage, messagePage } from '../server/assistant/feed'
import { trackModelRequests } from '../server/assistant/usage'
import { db } from '../server/db'
import { messages } from '../server/db/schema'
import { useTestChat, useTestDatabase } from './database'

const pool = useTestDatabase()
const chatId = useTestChat(pool)
const timeZone = 'Europe/Moscow'
const now = new Date('2026-03-31T21:15:00Z')
const usage = { input: 100, cached: 80, written: 10, written30m: 10, written12h: 0, output: 5, reasoning: 2 }

async function turn(text: string, timestamp: string, status: 'done' | 'error' | 'processing' = 'done') {
  const startedAt = new Date(timestamp)
  const completedAt = status === 'processing' ? null : new Date(startedAt.getTime() + 2345)
  const times = { startedAt, createdAt: startedAt, completedAt, status }
  const database = db(pool)
  const [user] = await database.insert(messages).values({
    chatId,
    role: 'user', text, clientId: randomUUID(), ...times,
  }).returning({ id: messages.id })
  await database.insert(messages).values({ chatId, role: 'assistant', replyTo: user!.id, text: 'Текст ответа', ...times })
  return async (kind: 'success' | 'error' | 'missing' | 'unknown') => {
    const model = kind === 'unknown' ? 'unknown-model' : 'gpt-6.1-terra'
    const finish = await trackModelRequests(pool, user!.id)({ model, startedAt })
    await finish({
      durationMs: 200, outcome: kind === 'success' ? 'success' : 'error', usage: kind === 'missing' ? undefined : usage,
    })
  }
}

beforeAll(async () => {
  await turn('Без статистики', '2026-03-29T20:00:00Z')
  const march = await turn('Март', '2026-03-31T20:59:59Z')
  await march('success')
  const april = await turn('Начало апреля', '2026-03-31T21:00:00Z')
  await april('success')
  await april('success')
  const failed = await turn('Частичный сбой', '2026-03-31T21:01:00Z', 'error')
  await failed('error')
  const unknown = await turn('Другой тариф', '2026-03-31T21:02:00Z', 'error')
  await unknown('unknown')
  const repeated = await turn('Сетевой повтор', '2026-03-31T21:03:00Z')
  await repeated('missing')
  await repeated('success')
  const pending = await turn('В процессе', '2026-03-31T21:04:00Z', 'processing')
  await pending('success')
})

it('считает все попытки хода, а долю кеша можно получить из сумм input и cached без удвоения токенов', async () => {
  const chat = await messagePage(pool, {}, timeZone)
  const page = await journalPage(pool, {}, timeZone, now)
  expect(chat.chat?.totalTokens).toEqual({ tokens: 630, unknown: true })
  expect(chat.chat?.totalCost).toEqual({ cost: '0.00025750', unknown: true })
  expect((await messagePage(pool, { limit: 1 }, timeZone)).chat).toEqual(chat.chat)
  expect(page.items.map(row => row.text)).toEqual([
    'Сетевой повтор', 'Другой тариф', 'Частичный сбой', 'Начало апреля', 'Март', 'Без статистики',
  ])
  for (const { messageId, outcome } of page.items) {
    expect(outcome).toEqual(chat.items.find(row => row.replyTo === messageId)?.outcome)
    expect(outcome.label).toBe('Ничего не изменено')
  }
  expect(page.items[0]?.outcome.usage).toEqual({ input: null, cached: null, output: null, cost: null, durationMs: 2345 })
  expect(page.items[1]?.outcome.usage).toMatchObject({ input: 100, cached: 80, output: 5, cost: null })
  expect(page.items[2]?.outcome.usage?.cost).toBe('0.00005150')
  expect(page.items[3]?.outcome.usage).toEqual({
    cost: '0.00010300', input: 200, output: 10, cached: 160, durationMs: 2345,
  })
  expect(page.items.at(-1)?.outcome.usage).toBeUndefined()
  expect(chat.items.at(-1)?.outcome).toBeUndefined()
})

it('суммы полных суток и текущего месяца не зависят от границы страницы и учитывают местную полночь', async () => {
  const first = await journalPage(pool, { limit: '2' }, timeZone, now)
  const second = await journalPage(pool, { limit: 2, before: first.nextBefore }, timeZone, now)
  const last = await journalPage(pool, { limit: 2, before: second.nextBefore }, timeZone, now)
  const april = { cost: '0.00020600', unknown: true }
  expect(first.days).toEqual({ '2026-04-01': april })
  expect(second.days).toEqual(first.days)
  expect(last.days).toEqual({
    '2026-03-31': { cost: '0.00005150', unknown: false },
    '2026-03-29': { cost: null, unknown: false },
  })
  for (const page of [first, second, last]) expect(page.month).toEqual({ start: '2026-04-01', total: april })
  expect(last.nextBefore).toBeNull()
  expect(first.items.map(item => item.text)).toEqual(['Сетевой повтор', 'Другой тариф'])
  expect(second.items.map(item => item.text)).toEqual(['Частичный сбой', 'Начало апреля'])
  const utc = await journalPage(pool, {}, 'UTC', now)
  expect(utc.month).toEqual({ start: '2026-03-01', total: { cost: '0.00025750', unknown: true } })
  expect(utc.days['2026-03-31']).toEqual(utc.month.total)
  await expect(journalPage(pool, { limit: 51 }, timeZone, now)).rejects.toMatchObject({ code: 'VALIDATION' })
})
