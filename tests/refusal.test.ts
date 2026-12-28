import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, beforeAll, expect, it } from 'vitest'
import { createChat, type Chat } from '../server/assistant/chat'
import type { ModelProvider, ModelReply } from '../server/assistant/provider'
import { db } from '../server/db'
import { changeGroups, journal, messages } from '../server/db/schema'
import { applyPlan } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
let chat: Chat
let refs: Record<string, string>
beforeAll(async () => {
  ({ refs } = await applyPlan([
    { op: 'createSection', name: 'Сад', ref: 's' },
    { op: 'createCollection', name: 'Полив', ref: 'c', sectionId: '$s' },
    { op: 'addField', collectionId: '$c', name: 'Литры', type: 'decimal', ref: 'n' },
  ], { pool, clientId: randomUUID(), source: 'Тест отказа' }))
})
afterEach(async () => { await chat?.close() })

const refusal = 'Не могу записать полив в таблицу. Грядка — 12 литров.'
const finish = (kind: ModelReply['kind'], text: string) => ({ reply: { kind, text }, calls: [] })
const record = () => ({ calls: [{ id: randomUUID(), name: 'applyPlan', arguments: JSON.stringify({ commands: [
  { op: 'createRecord', collectionId: refs.c, values: { [refs.n!]: '12' } },
] }) }] })

async function ask(step: ReturnType<ModelProvider['start']>['step'], text: string, sectionId: string | null = refs.s!) {
  chat = createChat({ pool, provider: { start: () => ({ step }) }, timeZone: 'Europe/Moscow' })
  const { id } = await chat.send({ clientId: randomUUID(), text, sectionId })
  await chat.idle()
  const [reply] = await db(pool).select().from(messages).where(eq(messages.replyTo, id))
  const changes = await db(pool).select({ kind: journal.kind }).from(journal)
    .innerJoin(changeGroups, eq(changeGroups.id, journal.groupId)).where(eq(changeGroups.messageId, id))
  return { reply: reply!, changes }
}

it.each([
  refusal,
  'У меня сейчас нет возможности добавлять записи в эту таблицу.',
  'К сожалению, запись мне недоступна: нет доступа, чтобы изменить таблицу.',
])('отказ без попытки записи возвращает модели, и она записывает: %s', async (text) => {
  const feedbacks: (string | undefined)[] = []
  let phase = 0
  const { reply, changes } = await ask(async ({ feedback }) => {
    feedbacks.push(feedback)
    return [finish('answer', text), record(), finish('saved', 'Записал 12 литров.')][phase++]!
  }, 'Вылил 12 литров на грядку')
  expect(feedbacks[1]).toContain('не было попытки записи')
  expect(changes).toEqual([{ kind: 'record' }])
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved', text: 'Записал 12 литров.' })
})

it('повторный отказ показывает без зацикливания', async () => {
  let phase = 0
  const { reply, changes } = await ask(async () => (phase++, finish('answer', refusal)), 'Вылил 12 литров')
  expect(phase).toBe(2)
  expect(changes).toEqual([])
  expect(reply).toMatchObject({ status: 'done', resultKind: 'answer', text: refusal })
})

it('после возврата отказа не верит ложному «записал»', async () => {
  let phase = 0
  const { reply, changes } = await ask(async () => phase++ ? finish('saved', 'Записал 12 литров.') : finish('answer', refusal), 'Вылил 12 литров')
  expect(changes).toEqual([])
  expect(reply.status).toBe('error')
})

it('на Главной просит переслать факт в раздел', async () => {
  const feedbacks: (string | undefined)[] = []
  const text = 'Вылил 12 литров'
  const { reply, changes } = await ask(async ({ feedback }) => {
    feedbacks.push(feedback)
    return feedback
      ? { reply: { kind: 'answer', text: '', transitions: [{ sectionId: refs.s!, draft: text }] }, calls: [] }
      : finish('answer', refusal)
  }, text, null)
  expect(feedbacks[1]).toContain('transitions')
  expect(changes).toEqual([])
  expect(reply.status).toBe('done')
})

it.each([
  'Не могу сказать, когда вы добавили грядку.',
  'Не удалось найти подходящих дней. Записей всего две.',
  'За неделю 12 литров.',
])('обычный ответ не переспрашивает: %s', async (text) => {
  let phase = 0
  const { reply } = await ask(async () => (phase++, finish('answer', text)), 'Сколько вылил?')
  expect(phase).toBe(1)
  expect(reply.text).toBe(text)
})
