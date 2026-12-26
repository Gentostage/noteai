import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import { openAIProvider } from '../server/assistant/openai'
import type { ModelProvider } from '../server/assistant/provider'
import { runTurn } from '../server/assistant/turn'
import { interruptModelRequests, trackModelRequests } from '../server/assistant/usage'
import { db } from '../server/db'
import { messages, modelRequests } from '../server/db/schema'
import { useTestChat, useTestDatabase } from './database'

const pool = useTestDatabase()
const chatId = useTestChat(pool)
const fakeKey = 'test-key-not-for-network'
const answer = { kind: 'answer' as const, text: 'Тренировок пока нет.' }
const answerItem = { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }
const usage = {
  input_tokens: 80,
  input_tokens_details: { cached_tokens: 64, cache_write_tokens: 8 },
  output_tokens: 20,
  output_tokens_details: { reasoning_tokens: 15 },
}

async function userMessage() {
  const [message] = await db(pool).insert(messages).values({
    chatId,
    role: 'user', text: 'Покажи тренировки.', clientId: randomUUID(),
  }).returning({ id: messages.id, text: messages.text })
  return message!
}

function send(message: Awaited<ReturnType<typeof userMessage>>, provider: ModelProvider) {
  return runTurn({
    pool, provider, message, scope: { chatId, sectionId: null }, history: [{ role: 'user', content: message.text }], timeZone: 'Europe/Moscow',
    currency: 'RUB', signal: AbortSignal.timeout(10_000), onStep: async () => {},
  })
}

const requestsFor = (id: string) => db(pool).select().from(modelRequests).where(eq(modelRequests.messageId, id))

function sse(type: string, response: object) {
  return new Response(`event: ${type}\ndata: ${JSON.stringify({ type, response })}\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

it('записывает отдельно временный сбой, его повтор и запрос после работы инструмента', async () => {
  const message = await userMessage()
  const pendingIds: string[] = []
  async function checkPending() {
    const [pending] = (await requestsFor(message.id)).filter(({ outcome }) => outcome === 'pending')
    expect(pending).toMatchObject({ model: 'gpt-6.1-terra', startedAt: expect.any(Date), cost: null })
    pendingIds.push(pending!.id)
  }
  const call = {
    type: 'function_call', id: 'tool_item', call_id: 'tool_call', name: 'describeCatalog', arguments: '{}',
  }
  const mixedUsage = {
    ...usage,
    input_tokens_details: {
      ...usage.input_tokens_details,
      cache_write_tokens_details: { ttl_30m_tokens: 5, ttl_12h_tokens: 3 },
    },
  }
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockImplementationOnce(async () => {
      await checkPending()
      const cause = Object.assign(new Error('Сброс соединения'), { code: 'ECONNRESET' })
      throw new TypeError('fetch failed', { cause })
    })
    .mockImplementationOnce(async () => {
      await checkPending()
      return sse('response.completed', { output: [call], usage })
    })
    .mockImplementationOnce(async () => {
      await checkPending()
      return sse('response.completed', { output: [answerItem], usage: mixedUsage })
    })

  await expect(send(message, openAIProvider({ apiKey: fakeKey, fetch }))).resolves.toEqual(answer)
  const rows = await requestsFor(message.id)
  expect(rows).toHaveLength(3)
  expect(pendingIds.map(id => rows.find(row => row.id === id))).toMatchObject([
    { outcome: 'error', durationMs: expect.any(Number), input: null, cached: null, output: null, cost: null },
    { outcome: 'success', input: 80, cached: 64, written: 8, written30m: 8, written12h: 0, output: 20,
      reasoning: 15, cost: '0.00012120', pricing: { currency: 'USD', standardMaxInput: 272_000 } },
    { outcome: 'success', written30m: 5, written12h: 3, cost: '0.00012495' },
  ])
})

it('сохраняет HTTP-ошибку без цены, а ошибку потока с полученными токенами и ценой', async () => {
  const http = await userMessage()
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ error: { message: 'Служебное сообщение' } }, { status: 500 }))
    .mockResolvedValueOnce(sse('response.failed', { usage }))
  const provider = openAIProvider({ apiKey: fakeKey, fetch })
  await expect(send(http, provider)).rejects.toThrow('Не удалось получить ответ от модели.')
  expect(await requestsFor(http.id)).toMatchObject([
    { outcome: 'error', durationMs: expect.any(Number), input: null, cost: null },
  ])

  const failed = await userMessage()
  await expect(send(failed, provider)).rejects.toThrow('Не удалось получить ответ от модели.')
  expect(await requestsFor(failed.id)).toMatchObject([
    { outcome: 'error', durationMs: expect.any(Number), input: 80, cost: '0.00012120' },
  ])
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('сохраняет токены для неизвестной модели и не создаёт строк без HTTP', async () => {
  const unknown = await userMessage()
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sse('response.completed', { output: [answerItem], usage }))
  await expect(send(unknown, openAIProvider({ apiKey: fakeKey, model: 'unknown-model', fetch }))).resolves.toEqual(answer)
  expect(await requestsFor(unknown.id)).toMatchObject([{ model: 'unknown-model', input: 80, pricing: null, cost: null }])

  const noKey = await userMessage()
  await expect(send(noKey, openAIProvider({ apiKey: '', fetch }))).rejects.toThrow('Задайте OPENAI_API_KEY')
  expect(await requestsFor(noKey.id)).toEqual([])

  const simulated = await userMessage()
  await expect(send(simulated, { start: () => ({ step: async () => ({ reply: answer, calls: [] }) }) })).resolves.toEqual(answer)
  expect(await requestsFor(simulated.id)).toEqual([])
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('при восстановлении помечает незавершённую попытку и игнорирует запоздавшее завершение', async () => {
  const message = await userMessage()
  const begin = trackModelRequests(pool, message.id)
  const request = { model: 'gpt-6.1-terra', startedAt: new Date() }
  const finishCompleted = await begin(request)
  await finishCompleted({ outcome: 'success', durationMs: 42 })
  const finishInterrupted = await begin(request)

  await interruptModelRequests(pool)
  await finishInterrupted({ outcome: 'success', durationMs: 120 })
  expect(await requestsFor(message.id)).toEqual(expect.arrayContaining([
    expect.objectContaining({ outcome: 'success', durationMs: 42, cost: null }),
    expect.objectContaining({ outcome: 'interrupted', durationMs: null, cost: null }),
  ]))
})
