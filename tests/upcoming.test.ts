import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createApp, toNodeListener } from 'h3'
import { expect, it } from 'vitest'
import { createChat } from '../server/assistant/chat'
import { setPassword } from '../server/auth'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan } from '../server/engine'
import { upcoming } from '../server/engine/upcoming'
import { createApi } from '../server/http/api'
import { upcomingSchema } from '../shared/upcoming'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const timeZone = 'Europe/Moscow'
const now = new Date('2030-07-14T20:59:59Z')
const midnight = new Date('2030-07-14T21:00:00Z')
const commandContext = () => ({ pool, timeZone, clientId: randomUUID(), source: 'Тест ближайших событий' })
const money = (amount: string) => ({ amount, currency: 'RUB' })

it('ограничивает единую выборку по сроку и ID, скрывает наступившие и недоступные строки', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Читательский клуб', ref: 'reading' },
    { op: 'createCollection', sectionId: '$reading', name: 'Залы', ref: 'rooms' },
    { op: 'addField', collectionId: '$rooms', name: 'Зал', type: 'text', ref: 'roomName' },
    { op: 'setTitleField', collectionId: '$rooms', fieldId: '$roomName' },
    { op: 'createRecord', collectionId: '$rooms', ref: 'room', values: { $roomName: 'Малый зал' } },
    { op: 'createCollection', sectionId: '$reading', name: 'Чтения', ref: 'days' },
    { op: 'addField', collectionId: '$days', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$days', fieldId: '$title' },
    { op: 'addField', collectionId: '$days', name: 'День', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$days', name: 'Зал', type: 'link', targetCollectionId: '$rooms', ref: 'place' },
    { op: 'setEvent', collectionId: '$days', event: { dateFieldId: '$day', labelFieldId: '$place' } },
    { op: 'createRecord', collectionId: '$days', ref: 'today', values: { $day: '2030-07-14', $title: 'Сегодня' } },
    { op: 'createRecord', collectionId: '$days', ref: 'localMidnight', values: { $day: '2030-07-15', $place: '$room' } },
    { op: 'createRecord', collectionId: '$days', ref: 'later', values: { $day: '2030-07-16', $title: 'Письма' } },
    { op: 'createRecord', collectionId: '$days', ref: 'deleted', values: { $day: '2030-07-15', $title: 'Удалённая строка' } },
    { op: 'deleteRecord', collectionId: '$days', recordId: '$deleted' },
    { op: 'createCollection', sectionId: '$reading', name: 'Прошедшие сезоны', ref: 'archived' },
    { op: 'addField', collectionId: '$archived', name: 'День', type: 'date', ref: 'archivedDay' },
    { op: 'setEvent', collectionId: '$archived', event: { dateFieldId: '$archivedDay' } },
    { op: 'createRecord', collectionId: '$archived', values: { $archivedDay: '2030-07-15' } },
    { op: 'archiveCollection', collectionId: '$archived' },
    { op: 'createSection', name: 'Открытые занятия', ref: 'sessions' },
    { op: 'createCollection', sectionId: '$sessions', name: 'Встречи', ref: 'times' },
    { op: 'addField', collectionId: '$times', name: 'Время', type: 'datetime', ref: 'time' },
    { op: 'addField', collectionId: '$times', name: 'Формат', type: 'choice', ref: 'kind' },
    { op: 'addOption', fieldId: '$kind', name: 'Беседа', ref: 'talk' },
    { op: 'setEvent', collectionId: '$times', event: { dateFieldId: '$time', labelFieldId: '$kind' } },
    { op: 'createRecord', collectionId: '$times', ref: 'already', values: { $time: now.toISOString() } },
    { op: 'createRecord', collectionId: '$times', ref: 'soon', values: { $time: '2030-07-14T20:59:59.500Z', $kind: '$talk' } },
    { op: 'createRecord', collectionId: '$times', ref: 'utcMidnight', values: { $time: midnight.toISOString() } },
  ], commandContext())
  const context = { pool, timeZone, now }
  const ordered = [refs.soon, ...[refs.localMidnight, refs.utcMidnight].sort(), refs.later]
  expect((await upcoming({}, context)).items.map(item => item.id)).toEqual(ordered)
  const result = await upcoming({ limit: 3 }, context)
  expect(result.items.map(item => item.id)).toEqual(ordered.slice(0, 3))
  expect(result.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: refs.soon, status: 'upcoming', label: 'Беседа', dateType: 'datetime' }),
    expect.objectContaining({ id: refs.localMidnight, status: 'upcoming', label: 'Малый зал', date: '2030-07-15', dateType: 'date' }),
    expect.objectContaining({ id: refs.utcMidnight, status: 'upcoming', label: 'Встречи' }),
  ]))
  expect(JSON.stringify(result)).not.toContain(refs.room!)
  expect((await upcoming({}, { ...context, now: midnight })).items.map(item => item.id)).toEqual([refs.later])

  const [chat] = await db(pool).insert(chats).values({ sectionId: refs.reading, title: 'Проверка прав раздела' }).returning()
  const scoped = { ...context, scope: { chatId: chat!.id, sectionId: refs.reading! } }
  expect((await upcoming({}, scoped)).items).toMatchObject([
    { id: refs.localMidnight, sectionId: refs.reading }, { id: refs.later, sectionId: refs.reading, label: 'Письма' },
  ])
  await expect(upcoming({ sectionId: refs.sessions }, scoped)).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
})

it('считает точные суммы и резерв, упорядочивает приоритеты, скрывает связанные будущие исполнения', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Заказы', ref: 'targets' },
    { op: 'addField', collectionId: '$targets', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$targets', fieldId: '$title' },
    { op: 'addField', collectionId: '$targets', name: 'К сроку', type: 'date', ref: 'due' },
    { op: 'addField', collectionId: '$targets', name: 'Величина', type: 'money', ref: 'goal' },
    { op: 'addField', collectionId: '$targets', name: 'Приоритет', type: 'integer', ref: 'priority' },
    { op: 'createCollection', sectionId: '$section', name: 'Поставки', ref: 'actions' },
    { op: 'addField', collectionId: '$actions', name: 'Дата', type: 'date', ref: 'actionDate' },
    { op: 'addField', collectionId: '$actions', name: 'Величина', type: 'money', ref: 'actionValue' },
    { op: 'addField', collectionId: '$actions', name: 'Заказ', type: 'link', targetCollectionId: '$targets', ref: 'link' },
    { op: 'setEvent', collectionId: '$actions', event: { dateFieldId: '$actionDate', valueFieldId: '$actionValue' } },
    { op: 'setEvent', collectionId: '$targets', event: { dateFieldId: '$due', valueFieldId: '$goal',
      obligation: { linkFieldId: '$link', priorityFieldId: '$priority', direction: 'negative' },
    } },
    { op: 'createRecord', collectionId: '$targets', ref: 'overdue', values: {
      $title: 'Партия А', $due: '2030-07-13', $goal: money('9007199254740993.05'),
    } },
    { op: 'createRecord', collectionId: '$targets', ref: 'first', values: {
      $title: 'Партия Б', $due: '2030-07-14', $goal: money('8'), $priority: 1,
    } },
    { op: 'createRecord', collectionId: '$targets', ref: 'second', values: {
      $title: 'Партия В', $due: '2030-07-14', $goal: money('9'), $priority: 2,
    } },
    { op: 'createRecord', collectionId: '$targets', ref: 'unprioritized', values: {
      $title: 'Партия Г', $due: '2030-07-14', $goal: money('4'),
    } },
    { op: 'createRecord', collectionId: '$targets', ref: 'closed', values: {
      $title: 'Партия Д', $due: '2030-07-13', $goal: money('5'),
    } },
    { op: 'createRecord', collectionId: '$actions', values: {
      $link: '$overdue', $actionDate: '2030-07-14', $actionValue: money('-9007199254740990.01'),
    } },
    { op: 'createRecord', collectionId: '$actions', ref: 'reserved', values: {
      $link: '$overdue', $actionDate: '2030-07-15', $actionValue: money('-1.02'),
    } },
    { op: 'createRecord', collectionId: '$actions', values: { $link: '$closed', $actionDate: '2030-07-13', $actionValue: money('-5') } },
    { op: 'createRecord', collectionId: '$actions', ref: 'independent', values: { $actionDate: '2030-07-16', $actionValue: money('2') } },
  ], commandContext())
  const context = { pool, timeZone, now }
  const input = { sectionId: refs.section }
  const { items } = await upcoming(input, context)
  expect(items.map(item => item.id)).toEqual([refs.overdue, refs.first, refs.second, refs.unprioritized, refs.independent])
  expect(items[0]).toMatchObject({
    label: 'Партия А', status: 'overdue', value: money('9007199254740993.05'), done: money('9007199254740990.01'),
    remaining: money('3.04'), reserved: money('1.02'), priority: null,
  })
  expect(items[1]).toMatchObject({ status: 'open', done: money('0'), reserved: money('0'), priority: 1 })
  expect(items.at(-1)).toMatchObject({ status: 'upcoming', value: money('2'), done: null, remaining: null, reserved: null })
  const completed = await upcoming({ ...input, includeCompleted: true }, context)
  expect(completed.items.find(item => item.id === refs.closed)).toMatchObject({ status: 'completed', done: money('5'), remaining: money('0') })
  const after = await upcoming(input, { ...context, now: midnight })
  expect(after.items[0]).toMatchObject({ status: 'overdue', done: money('9007199254740991.03'), remaining: money('2.02'), reserved: money('0') })
  expect(after.items.find(item => item.id === refs.first)?.status).toBe('overdue')
})

it('проверяет строгий лимит и требует действующую сессию для HTTP-запроса без модели', async () => {
  expect(upcomingSchema.parse({})).toEqual({ limit: 20, includeCompleted: false })
  for (const bad of [{ limit: 0 }, { limit: 101 }, { limit: '2' }, { includeCompleted: 'true' }, { extra: 1 }]) {
    expect(upcomingSchema.safeParse(bad).success).toBe(false)
  }
  const password = randomUUID()
  await setPassword(pool, password)
  const chat = createChat({ pool, timeZone, provider: { start() { throw new Error('Вызов модели при чтении') } } })
  const api = createApi(pool, chat, timeZone)
  const app = createApp()
  app.use(api.guard)
  app.use(api.handler)
  const server = createServer(toNodeListener(app))
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Нет локального порта')
    const base = `http://127.0.0.1:${address.port}/api/`
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    })
    expect((await post('upcoming', {}, { authorization: 'Bearer invalid' })).status).toBe(401)
    const login = await post('auth/login', { password, mode: 'bearer' }, { 'x-noteai': '1' })
    expect(login.status).toBe(200)
    const auth = { authorization: 'Bearer ' + (await login.json()).token }
    expect((await post('upcoming', { limit: 101 }, auth)).status).toBe(400)
    const response = await post('upcoming', { limit: 1 }, auth)
    expect(response.status).toBe(200)
    expect((await response.json()).items.length).toBeLessThanOrEqual(1)
  }
  finally {
    api.close()
    server.closeAllConnections()
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    await chat.close()
  }
})
