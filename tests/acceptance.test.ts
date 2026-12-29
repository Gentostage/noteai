import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { evaluationScenarios } from '../scripts/eval/scenarios'
import { acceptancePhrases } from '../scripts/eval/phrases'
import { createChat } from '../server/assistant/chat'
import { db } from '../server/db'
import { messages as feed } from '../server/db/schema'
import { useTestDatabase } from './database'
import { sportProvider } from './fixtures/sport'

const pool = useTestDatabase()

it('проходит все шесть шагов приёмки через чат с проверкой БД теми же условиями, что в eval', async () => {
  const chat = createChat({ pool, provider: sportProvider(), timeZone: 'Europe/Moscow' })
  try {
    const ids = new Set<string>()
    await evaluationScenarios[0]!.run(pool, async (text, options) => {
      const message = await chat.send({ clientId: randomUUID(), text, sectionId: options?.sectionId })
      ids.add(message.chatId)
      await chat.idle()
      expect((await chat.list({ chatId: message.chatId })).chat?.sectionId).toBe(options?.sectionId ?? null)
      const reply = (await db(pool).select().from(feed).where(eq(feed.replyTo, message.id)))[0]!
      expect(reply.steps.every(item => item.ok), JSON.stringify(reply.steps.at(-1))).toBe(true)
      expect(reply.status, reply.text).toBe('done')
      return reply.steps
    })
    expect(ids.size).toBe(2)
    const messages = (await Promise.all([...ids].map(chatId => chat.list({ chatId })))).flatMap(page => page.items)
    expect(messages).toHaveLength(12)
    expect(messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(acceptancePhrases)
  }
  finally { await chat.close() }
})
