import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, expect, it, vi } from 'vitest'
import { createChat, type Chat } from '../server/assistant/chat'
import { journalPage } from '../server/assistant/feed'
import type { ModelInput, ModelProvider, ModelReply } from '../server/assistant/provider'
import { listChats, readChat, updateChat } from '../server/assistant/threads'
import { instructions } from '../server/assistant/prompt'
import { db } from '../server/db'
import { chats, messages, modelRequests, rules } from '../server/db/schema'
import { applyPlan, changeNote, changeRule } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const timeZone = 'Europe/Moscow'
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест чатов' })
const answer = { kind: 'answer', text: 'Принято.' } as const
const input = (text: string, sectionId: string | null = null, chatId: string | null = null) =>
  ({ clientId: randomUUID(), sectionId, chatId, text })
const database = db(pool)
let chat: Chat
afterEach(async () => { await chat?.close() })

function connect(accept: (turn: ModelInput) => ModelReply = () => answer) {
  const provider: ModelProvider = {
    start(turn) {
      return { step: async () => ({ calls: [], reply: accept(turn) }) }
    },
  }
  chat = createChat({ pool, provider, timeZone })
}

it('создаёт чат вместе с первой фразой, не плодит пустые чаты при ошибках и повторах', async () => {
  connect()
  expect(await listChats(pool, {})).toEqual({ items: [] })
  expect(await chat.list()).toEqual({ items: [], chat: null, nextBefore: null })
  await expect(chat.send(input('   '))).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(chat.send(input('Неизвестный раздел', randomUUID()))).rejects.toMatchObject({ code: 'NOT_FOUND' })
  const phrase = input('   Первая   фраза\nпро   глину  ')
  const [a, b] = await Promise.all([chat.send(phrase), chat.send(phrase)])
  await chat.idle()
  expect(a.id).toBe(b.id)
  expect((await listChats(pool, {})).items).toMatchObject([
    {
      title: 'Первая фраза про глину', id: a.chatId, sectionId: null,
      totalTokens: { tokens: null, unknown: true }, totalCost: { cost: null, unknown: true },
      contextTokens: null, newTokens: { tokens: null, unknown: true }, cachedTokens: { tokens: null, unknown: true },
    },
  ])
  const other = await chat.send(input('С другой стороны'))
  await chat.idle()
  expect(other.chatId).not.toBe(a.chatId)
  await expect(chat.send({ ...phrase, chatId: other.chatId })).rejects.toMatchObject({ code: 'CONFLICT' })
  await updateChat(pool, { chatId: a.chatId, title: 'Мои изделия' })
  expect((await readChat(pool, a.chatId))?.title).toBe('Мои изделия')
  await updateChat(pool, { chatId: a.chatId, archived: true })
  expect((await listChats(pool, {})).items.map(item => item.id)).toEqual([other.chatId])
  await expect(chat.send(input('Ещё', null, a.chatId))).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect((await chat.send(phrase)).id).toBe(a.id)
  expect((await chat.list({ chatId: a.chatId })).items.map(m => m.text)).toEqual(['Первая   фраза\nпро   глину', 'Принято.'])
  expect(await database.select().from(chats)).toHaveLength(2)
})

it('показывает пустой чат без токенов и неизвестного расхода', async () => {
  connect()
  const [empty] = await database.insert(chats).values({ title: 'Пустой чат' }).returning({ id: chats.id })
  const listed = (await listChats(pool, {})).items.find(item => item.id === empty!.id)
  expect(listed).toMatchObject({
    contextTokens: null,
    newTokens: { tokens: null, unknown: false }, cachedTokens: { tokens: null, unknown: false },
    totalTokens: { tokens: null, unknown: false }, totalCost: { cost: null, unknown: false },
  })
  expect(await chat.list({ chatId: empty!.id })).toEqual({ chat: listed, items: [], nextBefore: null })
})

it('сохраняет область в журнале, исключает архивный раздел из навигации и не принимает туда сообщения', async () => {
  connect()
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Пение', ref: 's' }], context())
  const id = refs.s!
  const entry = await chat.send(input('Мой хор', id))
  await chat.idle()
  expect((await listChats(pool, { sectionId: id })).items).toHaveLength(1)
  await expect(chat.send(input('Подмена области', null, entry.chatId))).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await applyPlan([{ op: 'archiveSection', sectionId: id }], context())
  await expect(changeRule({ text: 'Правило во время обработки' }, {
    ...context(), scope: { chatId: entry.chatId, sectionId: id },
  })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  expect((await listChats(pool, { sectionId: id })).items).toEqual([])
  await expect(chat.send(input('Архив', id, entry.chatId))).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await expect(chat.send(input('Новый', id))).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect((await chat.list({ chatId: entry.chatId })).items).toHaveLength(2)
  expect((await journalPage(pool, {}, timeZone)).items[0]).toMatchObject({ sectionName: 'Пение', messageId: entry.id })
})

it('отдаёт всю переписку текущего чата за пределами 16 сообщений, изолирует даже соседний чат того же раздела', async () => {
  const calls: ModelInput[] = []
  connect(turn => { calls.push(turn); return answer })
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Керамика', ref: 's' }], context())
  const sectionId = refs.s!
  const { chatId } = await chat.send(input('Запомни номер мастерской', sectionId))
  await chat.idle()
  for (let i = 0; i < 10; i++) await chat.send(input('Проверка ' + i, sectionId, chatId))
  const other = await chat.send(input('Другой разговор', sectionId))
  await chat.send(input('Что было в начале?', sectionId, chatId))
  await chat.idle()
  expect(calls.at(-2)?.history).toEqual([{ role: 'user', content: 'Другой разговор' }])
  const history = calls.at(-1)!.history
  expect(history).toHaveLength(23)
  expect(history[0]?.content).toBe('Запомни номер мастерской')
  expect(history.at(-1)?.content).toBe('Что было в начале?')
  expect(history.some(row => row.content === 'Другой разговор')).toBe(false)
  const recent = await chat.list({ chatId, limit: 3 })
  expect(recent.items).toHaveLength(6)
  expect((await chat.list({ chatId: other.chatId, before: recent.nextBefore })).items).toEqual([])
  expect((await chat.list({ chatId })).items.every(item => item.chatId === chatId)).toBe(true)
})

it('изолирует справочники, правила и структуру во входе, основной получает только обзор каталога', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Парк', ref: 'a' },
    { op: 'createSection', name: 'Сцена', ref: 'b' },
    { op: 'createCollection', sectionId: '$b', name: 'Роли', ref: 'roles' },
    { op: 'addField', collectionId: '$roles', name: 'Персонаж', ref: 'character', type: 'text' },
    { op: 'createRecord', collectionId: '$roles', values: { $character: 'Король' } },
    { op: 'createCollection', sectionId: '$b', name: 'Репетиции', ref: 'practice' },
    { op: 'addField', collectionId: '$practice', name: 'Роль', type: 'link', targetCollectionId: '$roles' },
  ], context())
  const calls: ModelInput[] = []
  connect(turn => { calls.push(turn); return answer })
  await changeRule({ text: 'Дни с понедельника' }, context())
  await changeNote({ sectionId: refs.b, title: 'Черновые заметки', text: 'Открытый прогон раз в неделю', enabled: false }, context())
  const local = await chat.send(input('Проверка', refs.b))
  await chat.idle()
  await changeRule({ text: 'Репетиции в зале' }, { ...context(), scope: { chatId: local.chatId, sectionId: refs.b! } })
  await chat.send(input('Сцена', refs.b, local.chatId))
  await chat.send(input('Парк', refs.a))
  await chat.send(input('Основная сводка'))
  await chat.idle()
  expect(calls.map(c => c.instructions)).toEqual([instructions.section, instructions.section, instructions.section, instructions.home])
  const [first, stage, park, main] = calls.map(c => c.data)
  expect(first).not.toContain('Репетиции в зале')
  expect(stage).toContain('Репетиции в зале')
  expect(stage).toContain('Король')
  expect(stage).not.toContain(refs.a)
  expect(park).toContain('Дни с понедельника')
  expect(main).toContain('Репетиции в зале')
  expect(park).not.toContain('Репетиции в зале')
  for (const data of [first, stage, park, main]) {
    expect(data).not.toContain('Черновые заметки')
    expect(data).not.toContain('Открытый прогон раз в неделю')
  }
  for (const secret of ['Король', 'Персонаж', refs.character!]) {
    expect(main).not.toContain(secret)
    expect(park).not.toContain(secret)
  }
  expect(park).not.toContain(refs.b)
  expect(main).toContain(refs.b)
  expect(main).toContain('Роли')
  expect(main).toContain('Дни с понедельника')
})

it('проверяет переходы, показывает имя только активного раздела, возвращает исходную фразу на Главную', async () => {
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Клуб', ref: 's' }], context())
  const sendLink = vi.fn<() => ModelReply>()
    .mockReturnValueOnce({ ...answer, transitions: [{ sectionId: refs.s!, draft: '' }] })
    .mockReturnValueOnce({ ...answer, text: 'Открыть «Клуб»', transitions: [
      { sectionId: randomUUID(), draft: 'Данные' }, { sectionId: 'не ID', draft: '' }, { sectionId: null, draft: 'Текст' },
    ] })
    .mockReturnValueOnce({ ...answer, text: 'В другом чате', transitions: [
      { sectionId: randomUUID(), draft: 'Не показывать' }, { sectionId: null, draft: 'Подмена' },
    ] })
  connect(sendLink)
  const { chatId } = await chat.send(input('Ссылка'))
  await chat.send(input('Другая ссылка', null, chatId))
  const local = await chat.send(input('Другой раздел', refs.s))
  await chat.idle()
  const replies = (await chat.list({ chatId })).items.filter(m => m.role === 'assistant')
  expect(replies[0]?.transitions).toEqual([{ sectionId: refs.s, name: 'Клуб', draft: '' }])
  expect(replies[1]?.transitions).toBeUndefined()
  expect(replies[1]?.proposal).toBeUndefined()
  expect((await chat.list({ chatId: local.chatId })).items.at(-1)).toMatchObject({
    text: 'Это не про «Клуб».', transitions: [{ sectionId: null, name: 'Главная', draft: 'Другой раздел' }],
  })
  await applyPlan([{ op: 'archiveSection', sectionId: refs.s }], context())
  expect((await chat.list({ chatId })).items[1]?.transitions).toBeUndefined()
})

it('суммирует токены и стоимость всех запросов только этого чата, включая повторы и ошибки', async () => {
  connect()
  const { id, chatId } = await chat.send(input('Первый вопрос'))
  const other = await chat.send(input('Другой чат'))
  await chat.idle()
  await database.insert(modelRequests).values([
    {
      messageId: id, startedAt: new Date(0), model: 'gpt-6.1-terra', outcome: 'error',
      input: 300, cached: 40, output: 12, reasoning: 2, cost: '0.00000005',
    },
    { messageId: other.id, startedAt: new Date(9000), model: 'gpt-6.1-terra', outcome: 'success', input: 20, output: 5, cost: '10' },
  ])
  for (let i = 0; i < 5; i++) {
    const { id } = await chat.send(input('Короткий вопрос ' + i, null, chatId))
    await chat.idle()
    await database.insert(modelRequests).values([1, 2].map(n => ({
      messageId: id, startedAt: new Date(i * 1000 + n), model: 'gpt-6.1-terra', outcome: 'success' as const,
      input: 100_000 + i * 10 + n, cached: 25, output: 100, cost: n === 1 ? '0.00123456' : '0.00200001',
    })))
  }
  expect(await readChat(pool, chatId)).toMatchObject({
    totalTokens: { tokens: 1_001_527, unknown: false }, totalCost: { cost: '0.01617290', unknown: false }, longChat: false,
    contextTokens: 100_042,
    newTokens: { tokens: 1_001_237, unknown: false }, cachedTokens: { tokens: 290, unknown: false },
  })
  const latest = await chat.send(input('Статистика неполная', null, chatId))
  await chat.idle()
  await database.insert(modelRequests).values([
    { messageId: latest.id, model: 'Другая', startedAt: new Date(6000), input: 6400, cached: 400, outcome: 'error' },
    { messageId: latest.id, model: 'Другая', startedAt: new Date(7000), output: 60, cached: 5, outcome: 'error' },
  ])
  const { items } = await listChats(pool, {})
  const listed = items.find(item => item.id === chatId)
  expect(listed).toMatchObject({
    totalTokens: { tokens: 1_007_987, unknown: true }, totalCost: { cost: '0.01617290', unknown: true },
    contextTokens: 6400,
    newTokens: { tokens: 1_007_297, unknown: true }, cachedTokens: { tokens: 695, unknown: false },
  })
  expect((await chat.list({ chatId, limit: 1 })).chat).toEqual(listed)
  expect(items.find(item => item.id === other.chatId)).toMatchObject({
    totalTokens: { tokens: 25, unknown: false }, totalCost: { cost: '10', unknown: false },
    contextTokens: 20,
    newTokens: { tokens: 5, unknown: true }, cachedTokens: { tokens: null, unknown: true },
  })

  await database.insert(modelRequests).values({
    messageId: latest.id, model: 'Другая', startedAt: new Date(8000), outcome: 'interrupted',
  })
  expect((await chat.list({ chatId })).chat).toEqual({
    ...listed,
    cachedTokens: { tokens: 695, unknown: true },
  })
})

it('выбирает известный контекст по времени запроса, при совпадении по позиции сообщения и ID запроса', async () => {
  connect()
  const first = await chat.send(input('Первый вопрос'))
  const second = await chat.send(input('Второй вопрос', null, first.chatId))
  await chat.idle()
  const request = { model: 'gpt-6.1-terra', startedAt: new Date(2000), outcome: 'success' as const }
  await database.insert(modelRequests).values([
    { ...request, id: '00000000-0000-4000-8000-000000000005', messageId: first.id, input: 1000 },
    { ...request, id: '00000000-0000-4000-8000-000000000003', messageId: second.id, input: 700 },
    { ...request, id: '00000000-0000-4000-8000-000000000002', messageId: second.id, input: 800 },
  ])
  expect((await readChat(pool, first.chatId))?.contextTokens).toBe(700)

  await database.insert(modelRequests).values({
    ...request, id: '00000000-0000-4000-8000-000000000001', messageId: first.id, startedAt: new Date(3000), input: 500,
  })
  expect((await readChat(pool, first.chatId))?.contextTokens).toBe(500)
})

it('предлагает новый чат по размеру одной переписки, при жёстком пределе не теряет начало и не вызывает модель', async () => {
  const neverCalled = vi.fn(() => answer)
  connect(neverCalled)
  const [row] = await database.insert(chats).values({ title: 'Долгая переписка' }).returning()
  const chatId = row!.id
  const addHistory = async (count: number) => {
    await database.insert(messages).values(Array.from({ length: count }, () => ({
      chatId, role: 'user' as const, clientId: randomUUID(), text: 'Записка '.repeat(1900), status: 'done' as const,
    })))
  }
  await addHistory(4)
  expect((await readChat(pool, chatId))?.longChat).toBe(true)
  await addHistory(12)
  const { id } = await chat.send(input('Последний вопрос', null, chatId))
  await chat.idle()
  const [reply] = await database.select().from(messages).where(eq(messages.replyTo, id))
  expect(reply).toMatchObject({ status: 'error', needsNewChat: true })
  expect(reply?.text).toContain('Начните новый чат')
  expect(neverCalled).not.toHaveBeenCalled()
  const next = await chat.send(input('Новое начало'))
  await chat.idle()
  expect(neverCalled).toHaveBeenCalledTimes(1)
  expect((await readChat(pool, next.chatId))?.longChat).toBe(false)
})

it('не советует новый чат из-за размера данных, которые останутся в новом чате', async () => {
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Большой каталог', ref: 's' }], context())
  await database.insert(rules).values(Array.from({ length: 750 }, (_, i) => ({
    sectionId: refs.s, title: i + ' ' + 'Образец '.repeat(12), text: i + ' ' + 'Образец '.repeat(60),
  })))
  const respond = vi.fn(() => answer)
  connect(respond)
  const { chatId } = await chat.send(input('Короткий вопрос', refs.s))
  await chat.idle()
  const result = await chat.list({ chatId })
  expect(result.chat?.longChat).toBe(false)
  expect(result.items.at(-1)).toMatchObject({ status: 'error', needsNewChat: false })
  expect(result.items.at(-1)?.text).not.toContain('новый чат')
  expect(respond).not.toHaveBeenCalled()
})
