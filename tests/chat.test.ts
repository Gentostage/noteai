import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, expect, it } from 'vitest'
import { createChat, type Chat, type ChatEvent } from '../server/assistant/chat'
import { openAIProvider } from '../server/assistant/openai'
import type { ModelProvider } from '../server/assistant/provider'
import { db } from '../server/db'
import { messages } from '../server/db/schema'
import { applyPlan, describeCatalog, listCharts } from '../server/engine'
import { useTestChat, useTestDatabase } from './database'

const pool = useTestDatabase()
const chatId = useTestChat(pool)
const timeZone = 'Europe/Moscow'
const opened = new Set<Chat>()
function connect(provider: ModelProvider, timeoutMs?: number) {
  const chat = createChat({ pool, provider, timeZone, timeoutMs })
  opened.add(chat)
  return chat
}
afterEach(async () => {
  for (const chat of opened) await chat.close()
  opened.clear()
})

const command = (name: string) => ({
  text: '',
  calls: [{ id: randomUUID(), name: 'applyPlan', arguments: JSON.stringify({ commands: [{ op: 'createSection', name }] }) }],
})
const answer = { reply: { kind: 'answer' as const, text: 'Готово' }, calls: [] }
const saved = { reply: { kind: 'saved' as const, text: 'Готово' }, calls: [] }
const send = (chat: Chat, text: string) => chat.send({ clientId: randomUUID(), text })
async function reply(chat: Chat, id: string) {
  await chat.idle()
  return (await db(pool).select().from(messages).where(eq(messages.replyTo, id)))[0]!
}

it('сериализует очередь, подавляет одновременные повторы и не зависит от подписки', async () => {
  const calls: string[] = []
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const chat = connect({
    start({ history }) {
      return {
        async step({ onText }) {
          const text = history.at(-1)!.content
          calls.push(text)
          if (text === 'первый') {
            onText('Го')
            started.resolve(undefined)
            await release.promise
            onText('тово')
          }
          return answer
        },
      }
    },
  })
  const updates: ChatEvent[] = []
  const unsubscribe = chat.subscribe(e => updates.push(e))
  const original = { text: 'первый', clientId: randomUUID() }
  const [a, b, c] = await Promise.all([chat.send(original), chat.send(original), send(chat, 'второй')])
  await started.promise
  expect(a.id).toBe(b.id)
  expect(c.position).toBeGreaterThan(a.position)
  expect(calls).toEqual(['первый'])
  expect((await chat.list()).items.find(m => m.replyTo === a.id)).toMatchObject({ status: 'processing', text: '' })
  unsubscribe()
  release.resolve(undefined)
  expect(await reply(chat, a.id)).toMatchObject({ status: 'done', text: answer.reply.text })
  expect(calls).toEqual(['первый', 'второй'])
  expect(updates.filter(e => e.type === 'text')).toEqual([])
  expect(await chat.send(original)).toMatchObject({ status: 'done', id: a.id })
  expect((await chat.list()).items.filter(m => m.clientId === original.clientId)).toHaveLength(1)
})

it('после ошибки модели сообщает о сохранённой группе, скрывает внутренние детали и продолжает очередь', async () => {
  const chat = connect({
    start({ history }) {
      return {
        async step({ results }) {
          if (history.at(-1)?.content === 'продолжай') return answer
          if (!results.length) return command('Сохранённый раздел')
          throw new Error('Внутренняя ошибка адаптера')
        },
      }
    },
  })
  const first = await send(chat, 'сохрани')
  const second = await send(chat, 'продолжай')
  const failed = await reply(chat, first.id)
  expect(failed.status).toBe('error')
  expect(failed.text).toContain('Сохранённый раздел')
  expect(failed.text).not.toContain('Внутренняя ошибка адаптера')
  expect(failed.steps).toMatchObject([{ name: 'applyPlan', ok: true }])
  expect((await reply(chat, second.id)).status).toBe('done')
  expect((await describeCatalog({ pool })).sections.some(s => s.name === 'Сохранённый раздел')).toBe(true)
})

it('возвращает структурированную ошибку движка и выполняет исправленный план', async () => {
  let phase = 0
  let engineError: unknown
  const chat = connect({
    start: () => ({
      async step({ results }) {
        if (phase++ === 0) return {
          text: '', calls: [{ name: 'applyPlan', id: 'a', arguments: JSON.stringify({
            commands: [{ op: 'createCollection', sectionId: '$missing', name: 'Данные' }],
          }) }],
        }
        if (phase === 2) {
          engineError = JSON.parse(results[0]!.output)
          return command('Исправлено')
        }
        return saved
      },
    }),
  })
  const response = await reply(chat, (await send(chat, 'добавь')).id)
  expect(engineError).toMatchObject({ error: { code: 'NOT_FOUND', details: { ref: '$missing' } } })
  expect(response.steps).toMatchObject([{ ok: false }, { ok: true, result: { groupId: expect.any(String) } }])
  expect(response.status).toBe('done')
})

it('при перезапуске отмечает только прерванный ход, не запускает его повторно и обрабатывает ожидающий', async () => {
  const applied = Promise.withResolvers<undefined>()
  const old = connect({
    start: () => ({
      async step({ results }) {
        if (!results.length) return command('До остановки')
        applied.resolve(undefined)
        return new Promise(() => {})
      },
    }),
  })
  const first = await send(old, 'зависший')
  const second = await send(old, 'ожидающий')
  await applied.promise
  await old.close()
  const seen: string[] = []
  const restarted = connect({
    start({ history }) {
      seen.push(history.at(-1)!.content)
      return { step: async () => answer }
    },
  })
  await restarted.start()
  const interrupted = await reply(restarted, first.id)
  expect(interrupted.status).toBe('error')
  expect(interrupted.text).toMatch(/перезапущен.*\nУже применено:.*\n.*До остановки/)
  expect((await reply(restarted, second.id)).status).toBe('done')
  expect(await restarted.send({ clientId: first.clientId, text: first.text })).toMatchObject({ id: first.id, status: 'error' })
  expect(seen).toEqual(['ожидающий'])
})

it('отсутствие ключа отражается в сообщении, сервис продолжает работать', async () => {
  const chat = connect(openAIProvider({ apiKey: '' }))
  const message = await send(chat, 'привет')
  const failed = await reply(chat, message.id)
  expect(failed).toMatchObject({ status: 'error', text: expect.stringContaining('OPENAI_API_KEY') })
  expect(failed.text).not.toContain('Изменений нет.')
  expect((await chat.list()).items.find(m => m.id === failed.id)?.outcome?.label).toBe('Ничего не изменено')
})

it('останавливает неотвечающего провайдера и ограничивает повторные ошибки команд', async () => {
  const hung = connect({ start: () => ({ step: async () => new Promise(() => {}) }) }, 60)
  const timeout = await reply(hung, (await send(hung, 'таймаут')).id)
  expect(timeout).toMatchObject({ status: 'error', text: expect.stringContaining('время') })
  await hung.close()
  const repeated = connect({ start: () => ({ step: async () => command('') }) })
  const error = await reply(repeated, (await send(repeated, 'некорректные команды')).id)
  expect(error.status).toBe('error')
  expect(error.steps).toHaveLength(3)
  expect(error.steps.every(s => !s.ok)).toBe(true)
})

it('восстанавливает результат по журналу при остановке сразу после фиксации плана, до сохранения шага', async () => {
  const [user] = await db(pool).insert(messages).values({
    chatId,
    role: 'user', text: 'Создай курс', clientId: randomUUID(), startedAt: new Date(),
  }).returning()
  const messageId = user!.id
  await db(pool).insert(messages).values({ chatId, role: 'assistant', replyTo: messageId, text: '' })
  await applyPlan([
    { op: 'createSection', name: 'Учёба', ref: 's' },
    { op: 'createCollection', name: 'Курсы', ref: 'courses', sectionId: '$s' },
    { op: 'addField', collectionId: '$courses', type: 'text', name: 'Название', ref: 'title' },
    { op: 'setTitleField', collectionId: '$courses', fieldId: '$title' },
    { op: 'createRecord', collectionId: '$courses', values: { $title: 'Акварель' } },
  ], { pool, clientId: randomUUID(), source: user!.text, messageId })
  let modelCalled = false
  const restarted = connect({
    start() {
      modelCalled = true
      return { step: async () => answer }
    },
  })
  await restarted.start()
  const failed = await reply(restarted, messageId)
  expect(failed).toMatchObject({ status: 'error', steps: [] })
  expect(failed.text).toContain('Учёба')
  expect(failed.text).toContain('Курсы')
  expect(failed.text).toContain('Акварель')
  expect(modelCalled).toBe(false)
})

it('через инструменты чата меняет и убирает график, затем отменяет все четыре группы сообщения', async () => {
  let sectionId: string
  let collectionId: string
  let chartId: string
  const chat = connect({
    start({ history }) {
      const undo = history.at(-1)?.content === 'отмени последнее'
      let index = 0
      return {
        async step({ results }) {
          const call = (name: string, args: unknown) => ({
            text: '', calls: [{ id: randomUUID(), name, arguments: JSON.stringify(args) }],
          })
          const last = results.length && JSON.parse(results[0]!.output)
          if (last.error) throw new Error(last.error.message)
          if (undo) return results.length ? saved : call('undo', {})
          const chart = (title: string) => ({
            title, sectionId, type: 'number', query: { collectionId, aggregates: [{ key: 'n', op: 'count' }] },
          })
          switch (index++) {
            case 0:
              return call('applyPlan', { commands: [
                { op: 'createSection', name: 'Модель', ref: 's' },
                { op: 'createCollection', sectionId: '$s', name: 'Примеры', ref: 'c' },
              ] })
            case 1:
              sectionId = last.refs.s
              collectionId = last.refs.c
              return call('saveChart', chart('Примеры'))
            case 2:
              return call('listCharts', {})
            case 3:
              chartId = last[0].id
              return call('saveChart', { ...chart('Новая подпись'), chartId, expectedVersion: last[0].version })
            case 4:
              return call('removeChart', { chartId, expectedVersion: 2 })
            default: return saved
          }
        },
      }
    },
  })
  const created = await send(chat, 'Создай раздел, сделай график, переименуй его и убери')
  const result = await reply(chat, created.id)
  expect(result.status).toBe('done')
  expect(result.steps.map(s => s.name)).toEqual(['applyPlan', 'saveChart', 'listCharts', 'saveChart', 'removeChart'])
  expect((await describeCatalog({ pool })).sections.some(s => s.id === sectionId)).toBe(true)
  expect(await listCharts({ pool })).toEqual([])
  const undo = await send(chat, 'отмени последнее')
  expect(await reply(chat, undo.id)).toMatchObject({ status: 'done', steps: [{ name: 'undo', ok: true }] })
  expect((await describeCatalog({ pool })).sections.some(s => s.id === sectionId)).toBe(false)
  expect(await listCharts({ pool })).toEqual([])
  const { rows } = await pool.query(`
    select u.id from app.change_groups u
    join app.change_groups g on u.undo_of = g.id
    where u.message_id = $1 and g.message_id = $2`, [undo.id, created.id])
  expect(rows).toHaveLength(4)
})

it('останавливает бесконечные обращения к инструментам и ограничивает размер потока', async () => {
  const chat = connect({
    start({ history }) {
      return {
        async step({ onText }) {
          if (history.at(-1)?.content === 'длинный ответ') {
            const text = 'я'.repeat(12001)
            onText(text)
            return { reply: { kind: 'answer', text }, calls: [] }
          }
          return { text: '', calls: [{ id: randomUUID(), name: 'describeCatalog', arguments: '{}' }] }
        },
      }
    },
  })
  const endless = await reply(chat, (await send(chat, 'много шагов')).id)
  expect(endless.steps).toHaveLength(20)
  expect(endless).toMatchObject({ status: 'error', text: expect.stringContaining('лимит шагов') })
  const long = await reply(chat, (await send(chat, 'длинный ответ')).id)
  expect(long).toMatchObject({ status: 'error', text: expect.stringContaining('размер ответа') })
  expect(long.text).not.toContain('яяя')
})
