import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, expect, it, vi } from 'vitest'
import { createChat, type Chat, type ChatEvent } from '../server/assistant/chat'
import type { ModelProvider, ModelReply, ModelStep } from '../server/assistant/provider'
import { db } from '../server/db'
import { changeGroups, journal, messages } from '../server/db/schema'
import { applyPlan } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
let chat: Chat
afterEach(async () => { await chat?.close() })

const claim = 'Запланировал визит к ветеринару на 29 декабря в 15:00.'
const phrase = '29 декабря в 15 к ветеринару'
const finish = (kind: ModelReply['kind'], text: string) => ({ reply: { kind, text }, calls: [] })
const call = (name: string, input: unknown) => ({
  calls: [{ id: randomUUID(), name, arguments: JSON.stringify(input) }],
})

function start(step: ReturnType<ModelProvider['start']>['step']) {
  chat = createChat({ pool, provider: { start: () => ({ step }) }, timeZone: 'Europe/Moscow' })
  const updates: ChatEvent[] = []
  chat.subscribe(event => updates.push(event))
  return updates
}

async function result(id: string) {
  await chat.idle()
  const [reply] = await db(pool).select().from(messages).where(eq(messages.replyTo, id))
  const changes = await db(pool).select({ kind: journal.kind }).from(journal)
    .innerJoin(changeGroups, eq(changeGroups.id, journal.groupId)).where(eq(changeGroups.messageId, id))
  return { reply: reply!, changes }
}

it('после сохранения записи в памяти оставляет вопрос о недостающем параметре', async () => {
  const question = 'За какой день добавить запись?'
  start(async ({ results }) => !results.length
    ? call('saveNote', { title: 'Время', text: 'Точное время записывать в примечании.', enabled: true })
    : finish('clarification', question))
  const { id } = await chat.send({ clientId: randomUUID(), text: 'Запомни про время и добавь запись.' })
  const { reply, changes } = await result(id)
  expect(changes).toEqual([{ kind: 'rule' }])
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved', text: 'Сохранил запись в памяти «Время».\n' + question })
})

it('на повтор команды в этом ходе возвращает ID первой записи в памяти и пишет её один раз', async () => {
  const saved: { id: string, version: number, alreadyApplied?: boolean }[] = []
  start(async ({ results }) => {
    if (results[0]) saved.push(JSON.parse(results[0].output))
    if (saved.length < 2) return call('saveNote', { title: 'Надпись', text: 'Читать слева направо.' })
    return finish('saved', 'Запись в памяти сохранена.')
  })
  const { id } = await chat.send({ clientId: randomUUID(), text: 'Сохрани заметку о надписи' })
  const { reply, changes } = await result(id)
  expect(saved[0]?.id).toBeTruthy()
  expect(saved[1]).toMatchObject({ id: saved[0]?.id, version: 1, alreadyApplied: true })
  expect(changes).toEqual([{ kind: 'rule' }])
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved' })
})

it('не подтверждает отклонённую запись вместе с успешной и даёт продолжить в том же чате', async () => {
  let step = 0
  const wrong = 'Сохранил обе записи в памяти.'
  const note = { title: 'Первая', text: 'Первый текст' }
  start(async () => {
    switch (++step) {
      case 1: return call('saveNote', note)
      case 2: return call('saveNote', { ...note, text: 'Другой текст' })
      case 3: return finish('saved', wrong)
      case 4: return call('saveNote', { title: 'Вторая', text: 'Другой текст' })
      default: return finish('saved', 'Вторая сохранена.')
    }
  })
  const first = await chat.send({ clientId: randomUUID(), text: 'Запиши две заметки' })
  const { reply, changes } = await result(first.id)
  expect(changes).toHaveLength(1)
  expect(reply.steps).toMatchObject([
    { ok: true, label: 'Добавил запись в памяти «Первая» · Профиль' },
    { ok: false, label: 'Не удалось изменить запись в памяти' },
  ])
  expect(reply.text).not.toContain(wrong)
  expect(reply.text).toContain('Первая')
  expect(reply.text).toContain('Не удалось')
  const second = await chat.send({ clientId: randomUUID(), chatId: first.chatId, text: 'Назови вторую «Вторая».' })
  expect((await result(second.id)).reply).toMatchObject({ status: 'done', resultKind: 'saved', text: 'Сохранил запись в памяти «Вторая».' })
})

it('не публикует ложное сохранение ни в SSE, ни в ленте, даёт исправиться в том же ходе', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Питомец', ref: 's' },
    { op: 'createCollection', name: 'Визиты', ref: 'c', sectionId: '$s' },
    { op: 'addField', collectionId: '$c', name: 'Время', type: 'datetime', ref: 'at' },
  ], { pool, clientId: randomUUID(), source: 'Тест визита' })
  const attempted = Promise.withResolvers<string | undefined>()
  const proceed = Promise.withResolvers<undefined>()
  let phase = 0
  const corrected = 'Визит к ветеринару сохранён на 29 декабря в 15:00.'
  const updates = start(async ({ feedback, onText }) => {
    switch (++phase) {
      case 1:
        onText(claim)
        return finish('saved', claim)
      case 2:
        attempted.resolve(feedback)
        await proceed.promise
        return call('applyPlan', { commands: [{
          op: 'createRecord', collectionId: refs.c, values: { [refs.at!]: '2026-12-29T15:00:00+03:00' },
        }] })
      default: return finish('saved', corrected)
    }
  })
  const { id, chatId } = await chat.send({ clientId: randomUUID(), text: phrase, sectionId: refs.s })
  try {
    await Promise.race([attempted.promise, chat.idle()])
    expect(phase).toBe(2)
    expect(await attempted.promise).toContain('NOT_SAVED')
    expect(JSON.stringify(updates)).not.toContain(claim)
    expect((await chat.list({ chatId })).items.find(m => m.replyTo === id)).toMatchObject({ text: '', status: 'processing' })
  }
  finally { proceed.resolve(undefined) }
  const { reply, changes } = await result(id)
  expect(reply).toMatchObject({ resultKind: 'saved', status: 'done', text: corrected })
  expect(changes).toEqual([{ kind: 'record' }])
  expect(JSON.stringify(updates)).not.toContain(claim)
  expect(updates.filter(e => e.type === 'text').map(e => e.delta).join('')).toBe(corrected)
})

it.each(['saved', 'answer', 'clarification'] as const)('не принимает ложное «запланировал» с видом %s после чтения или ошибки', async (kind) => {
  let phase = 0
  const updates = start(async ({ onText }) => {
    if (++phase === 1) return call('describeCatalog', {})
    if (phase === 2) return call('applyPlan', { commands: [{ op: 'createCollection', sectionId: '$absent', name: 'Пусто' }] })
    onText(claim)
    return finish(kind, claim)
  })
  const { id } = await chat.send({ clientId: randomUUID(), text: phrase })
  const { reply, changes } = await result(id)
  expect(phase).toBe(4)
  expect(reply).toMatchObject({ status: 'error', text: expect.stringContaining('Не записано'), resultKind: null })
  expect(changes).toEqual([])
  expect(JSON.stringify([updates, await chat.list()])).not.toContain(claim)
})

it.each(['answer', 'clarification'] as const)('если запись уже есть, заменяет неверный вид %s фактом из журнала без новой команды', async (kind) => {
  const name = 'Визиты ' + kind
  const run = vi.fn(async ({ results }: ModelStep) => results.length
    ? finish(kind, 'Ничего не получилось.')
    : call('applyPlan', { commands: [{ op: 'createSection', name }] }))
  const events = start(run)
  const { id } = await chat.send({ clientId: randomUUID(), text: 'Создай ' + name })
  const { reply, changes } = await result(id)
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved', text: expect.stringContaining(name) })
  expect(JSON.stringify(events)).not.toContain('Ничего не получилось.')
  expect(changes).toEqual([{ kind: 'section' }])
  expect(run).toHaveBeenCalledTimes(2)
})

it('не даёт выдать то же неподтверждённое действие за обычный ответ при исправлении', async () => {
  const run = vi.fn(async ({ feedback }: ModelStep) => feedback
    ? finish('answer', 'Визит к врачу в расписании.')
    : finish('saved', claim))
  const events = start(run)
  const { id } = await chat.send({ clientId: randomUUID(), text: phrase })
  expect((await result(id)).reply).toMatchObject({ status: 'error', text: expect.stringMatching(/^Не записано/) })
  expect(events.filter(event => event.type === 'text')).toHaveLength(0)
  expect(run).toHaveBeenCalledTimes(2)
})

it('после ложного подтверждения допускает уточнение без записи и показывает, что запись не состоялась', async () => {
  const run = vi.fn(async ({ feedback }: ModelStep) => feedback
    ? finish('clarification', 'На какое время записать визит?')
    : finish('saved', claim))
  start(run)
  const { id } = await chat.send({ clientId: randomUUID(), text: 'Запиши визит к врачу' })
  expect((await result(id)).reply).toMatchObject({
    status: 'done', resultKind: 'clarification', text: 'Не записано. На какое время записать визит?',
  })
  expect(run).toHaveBeenCalledTimes(2)
})

it('не засчитывает запись от предыдущего сообщения и не тратит второй запрос на вопрос и уточнение', async () => {
  const run = vi.fn(async ({ results }: ModelStep) => {
    switch (run.mock.calls.length) {
      case 1: return call('applyPlan', { commands: [{ op: 'createSection', name: 'Приёмы' }] })
      case 2: return finish('saved', 'Создал раздел.')
      case 3: return finish('answer', 'Визит ещё не записан.')
      case 4: return finish('clarification', 'На какое время записать визит?')
      default: return finish('saved', results.length ? 'Запись сделана.' : 'Готово.')
    }
  })
  start(run)
  for (const [text, kind] of [['Заведи приёмы', 'saved'], ['Визит уже есть?', 'answer'], ['Запиши визит', 'clarification']] as const) {
    const { id } = await chat.send({ clientId: randomUUID(), text })
    expect((await result(id)).reply).toMatchObject({ status: 'done', resultKind: kind })
  }
  expect(run).toHaveBeenCalledTimes(4)
  const { id } = await chat.send({ clientId: randomUUID(), text: phrase })
  const { reply, changes } = await result(id)
  expect(reply.status).toBe('error')
  expect(changes).toEqual([])
  expect(run).toHaveBeenCalledTimes(6)
})

it('после одного правила и чтения сообщает только о правиле, не публикует обещание модели', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Пробег', ref: 's' },
    { op: 'createCollection', name: 'Автомобили', ref: 'cars', sectionId: '$s' },
  ], { pool, clientId: randomUUID(), source: 'Тест правила' })
  const promise = 'Теперь пробег виден рядом с каждой машиной.'
  const run = vi.fn(async ({ onText }: ModelStep) => {
    switch (run.mock.calls.length) {
      case 1: return call('saveNote', { title: 'Пробег', text: 'Учитывать пробег по автомобилям', enabled: true })
      case 2: return call('runQuery', { collectionId: refs.cars })
      default:
        onText(promise)
        return finish('saved', promise)
    }
  })
  const events = start(run)
  const { id } = await chat.send({ clientId: randomUUID(), text: 'Хочу видеть суммарный пробег каждой машины' })
  const { reply, changes } = await result(id)
  expect(changes).toEqual([{ kind: 'rule' }])
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved', text: 'Сохранил запись в памяти «Пробег».' })
  expect(JSON.stringify([events, await chat.list()])).not.toContain(promise)
  expect(run).toHaveBeenCalledTimes(3)
})

it('после чтения даёт объяснить, зачем раньше добавили запись', async () => {
  const explanation = 'В прошлом ходе я добавил её, чтобы сохранить дату встречи.'
  const run = vi.fn(async ({ results, feedback }: ModelStep) => {
    if (feedback) return finish('answer', explanation)
    if (results.length) return finish('answer', 'Я добавил её, чтобы сохранить дату встречи.')
    return call('describeCatalog', {})
  })
  start(run)
  const { id } = await chat.send({ clientId: randomUUID(), text: 'Зачем в таблице появилась эта запись?' })
  const { reply, changes } = await result(id)
  expect(run).toHaveBeenCalledTimes(3)
  expect(run.mock.calls[2]?.[0].feedback).toContain('прежнем действии')
  expect(reply).toMatchObject({ status: 'done', resultKind: 'answer', text: explanation })
  expect(changes).toEqual([])
})

it('после «Записал» с видом answer позволяет выполнить настоящую запись', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Встречи', ref: 's' },
    { op: 'createCollection', name: 'Планы', ref: 'c', sectionId: '$s' },
    { op: 'addField', collectionId: '$c', name: 'Название', type: 'text', ref: 'title' },
  ], { pool, clientId: randomUUID(), source: 'Тест встречи' })
  start(async ({ feedback, results }) => {
    if (feedback) return call('applyPlan', { commands: [{
      op: 'createRecord', collectionId: refs.c, values: { [refs.title!]: 'Встреча' },
    }] })
    return results.length ? finish('saved', 'Встреча записана.') : finish('answer', 'Записал.')
  })
  const { id } = await chat.send({ clientId: randomUUID(), text: 'Запиши встречу', sectionId: refs.s })
  const { reply, changes } = await result(id)
  expect(reply).toMatchObject({ status: 'done', resultKind: 'saved', text: 'Встреча записана.' })
  expect(changes).toEqual([{ kind: 'record' }])
})

it('показывает повторный answer с предупреждением, если текст всё ещё похож на подтверждение', async () => {
  const run = vi.fn(async ({ feedback }: ModelStep) => finish('answer', feedback ? 'Я добавил встречу.' : 'Записал.'))
  const events = start(run)
  const { id } = await chat.send({ clientId: randomUUID(), text: 'Запиши встречу' })
  const { reply, changes } = await result(id)
  expect(run).toHaveBeenCalledTimes(2)
  expect(reply).toMatchObject({ status: 'done', resultKind: 'answer', text: 'Сейчас ничего не изменено.\nЯ добавил встречу.' })
  expect(events.filter(event => event.type === 'text').map(event => event.delta).join('')).toBe(reply.text)
  expect(changes).toEqual([])
})

it('не принимает повторный answer после неудачной попытки выполнить действие при исправлении', async () => {
  start(async ({ feedback }) => feedback
    ? call('applyPlan', { commands: [{ op: 'createCollection', sectionId: '$absent', name: 'Планы' }] })
    : finish('answer', 'Записал.'))
  const { id } = await chat.send({ clientId: randomUUID(), text: 'Запиши встречу' })
  const { reply, changes } = await result(id)
  expect(reply.steps).toMatchObject([{ ok: false }])
  expect(reply).toMatchObject({ status: 'error', text: expect.stringMatching(/^Не записано/) })
  expect(changes).toEqual([])
})
