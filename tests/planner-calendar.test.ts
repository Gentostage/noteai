import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import type { PlannerCalendarItem } from '../shared/planner-calendar'
import { db } from '../server/db'
import { chats, entries } from '../server/db/schema'
import { applyPlan, changeEntries, describeCatalog, findEntries, periodSummary, readReminders } from '../server/engine'
import { homeReader } from '../server/engine/home'
import { plannerCalendar } from '../server/engine/planner-calendar'
import { plannerTasks } from '../server/engine/planner-tasks'
import { withTemporaryDatabase } from './temp-db'

const timeZone = 'Europe/Moscow'
const now = new Date('2030-07-14T20:59:59Z')
const context = (pool: Pool) => ({ pool, timeZone, now, source: 'Тест ежедневника', clientId: randomUUID() })
const itemId = (item: PlannerCalendarItem) => item.kind === 'entry' ? item.entry.id : item.cardId

it('показывает каждый местный день периода, метку, родителя и состояние прямых подзаписей', () =>
  withTemporaryDatabase(async (pool) => {
    const ctx = context(pool)
    const { refs } = await applyPlan([{ op: 'createSection', name: 'Походы', ref: 'label' }], ctx)
    const labelSectionId = refs.label!
    const id = { parent: randomUUID(), appointment: randomUUID(), interval: randomUUID(), late: randomUUID(), checked: randomUUID() }
    await db(pool).insert(entries).values([
      { id: id.parent, title: 'Маршрут', body: 'Сверить список стоянок', labelSectionId,
        startDate: '2030-07-12', endDate: '2030-07-16', done: false },
      { id: id.appointment, title: 'Отправление', parentId: id.parent, labelSectionId,
        startAt: '2030-07-14T21:00:00Z' },
      { id: id.interval, title: 'Ночная вахта', startAt: '2030-07-14T20:00:00Z', endAt: '2030-07-14T22:00:00Z' },
      { id: id.late, title: 'Купить билет', parentId: id.parent, labelSectionId, startDate: '2030-07-12', done: false },
      { id: id.checked, title: 'Проверить карту', parentId: id.parent, labelSectionId,
        startDate: '2030-07-13', done: true, doneAt: now.toISOString() },
      { title: 'Старая подготовка', parentId: id.parent, labelSectionId, startDate: '2030-07-01', done: false, archived: true },
      { title: 'Временная запись', startDate: '2030-07-13', done: false, expiresAt: now.toISOString() },
      { title: 'Без даты', done: false },
    ])

    const result = await plannerCalendar({ from: '2030-07-12', to: '2030-07-15' }, ctx)
    expect(result.overdue.map(itemId)).toEqual([id.late])
    expect(result.overdueSelection).toEqual((await plannerTasks({}, ctx)).overdue)
    expect(result.days.map(({ date, items }) => [date, items.map(itemId)])).toEqual([
      ['2030-07-12', expect.arrayContaining([id.parent, id.late])],
      ['2030-07-13', expect.arrayContaining([id.parent, id.checked])],
      ['2030-07-14', [id.parent, id.interval]],
      ['2030-07-15', [id.parent, id.interval, id.appointment]],
    ])
    expect(result.days[3]!.items).toMatchObject([
      { kind: 'entry', contextLabel: 'Походы', entry: { id: id.parent, preview: 'Сверить список стоянок', childCount: 3, taskCount: 2, doneCount: 1 } },
      { kind: 'entry', entry: { id: id.interval } },
      { kind: 'entry', contextLabel: 'Маршрут', entry: { id: id.appointment, parentId: id.parent, childCount: 0, taskCount: 0, doneCount: 0 } },
    ])
    const next = await plannerCalendar({ from: '2030-07-16', to: '2030-07-16' }, ctx)
    expect(next.days.map(({ date, items }) => [date, items.map(itemId)])).toEqual([['2030-07-16', [id.parent]]])
    const after = await plannerCalendar({ from: '2030-07-17', to: '2030-07-17' }, ctx)
    expect(after.days).toEqual([])
    expect(after.overdue.map(itemId)).toEqual([id.late])
  }))

it('показывает под периодом прямые дела без собственной даты один раз и в порядке дерева', () =>
  withTemporaryDatabase(async (pool) => {
    const ctx = context(pool)
    const { refs } = await changeEntries([
      { op: 'create', title: 'Выставка', ref: 'a', startDate: '2030-07-14', endDate: '2030-07-17' },
      { op: 'create', title: 'Собрать стенд', parentId: '$a', done: true, ref: 'b' },
      { op: 'create', title: 'Чертёж', parentId: '$b', done: true },
      { op: 'create', title: 'Подписи', parentId: '$a', done: false, ref: 'c' },
      { op: 'create', title: 'Предисловие', parentId: '$a' },
      { op: 'create', title: 'Закрыть', parentId: '$a', done: false, startDate: '2030-07-17' },
    ], ctx)
    const result = await plannerCalendar({ from: '2030-07-14', to: '2030-07-17' }, ctx)
    expect(result.undatedTasks).toMatchObject([
      { id: refs.b, parentId: refs.a, done: true },
      { id: refs.c, parentId: refs.a, done: false },
    ])
    expect(result.days.map(day => day.items.length)).toEqual([1, 1, 1, 2])
  }))

it('показывает сроки действующих карточек только в датах календаря и учитывает текущую последнюю колонку', () =>
  withTemporaryDatabase(async (pool) => {
    const ctx = context(pool)
    const database = db(pool)
    const boardId = randomUUID()
    const columnIds = [randomUUID(), randomUUID()].sort()
    const working = columnIds[0]!
    const last = columnIds[1]!
    const id = { past: randomUUID(), future: randomUUID(), finished: randomUUID() }
    const range = { from: '2030-07-13', to: '2030-07-15' }
    const area = 'boards' as const
    await database.insert(entries).values([
      { area, id: boardId, title: 'Выставка керамики', folder: true },
      { area, id: working, title: 'В работе', folder: true, parentId: boardId, position: 1 },
      { area, id: last, title: 'Готово', folder: true, parentId: boardId, position: 1 },
      { area, title: 'Удалённая колонка', folder: true, parentId: boardId, position: 3, archived: true },
      { area, id: id.past, title: 'Обжечь чашки', parentId: working, dueDate: range.from, body: 'Описание карточки' },
      { area, id: id.future, title: 'Подобрать полку', parentId: working, dueDate: range.to },
      { area, id: id.finished, title: 'Разметить витрину', parentId: last, dueDate: range.to },
      { area, title: 'Пробный эскиз', parentId: working, dueDate: range.to, shelvedAt: now.toISOString() },
      { area, title: 'Старая витрина', parentId: working, dueDate: range.to, archived: true },
      { area, title: 'Заказать бумагу', parentId: working, dueDate: '2030-07-16' },
      { area, title: 'Найти материалы', parentId: working },
    ])

    const item = (cardId: string, title: string) => ({ kind: 'boardCard', boardId, boardTitle: 'Выставка керамики', cardId, title })
    expect(await plannerCalendar(range, ctx)).toEqual({
      overdue: [], overdueSelection: expect.objectContaining({ today: '2030-07-14' }), undatedTasks: [], days: [
        { date: range.from, items: [item(id.past, 'Обжечь чашки')] },
        { date: range.to, items: [item(id.future, 'Подобрать полку')] },
      ],
    })
    expect((await homeReader(pool, timeZone)(now)).upcoming).toEqual([])
    expect(await readReminders(ctx)).toMatchObject({ items: [], nextAt: null })

    const { planner } = await describeCatalog(ctx)
    const sectionId = planner!.id
    const [chat] = await database.insert(chats).values({ sectionId, title: 'Тестовый чат' }).returning({ chatId: chats.id })
    const chatContext = { ...ctx, scope: { sectionId, chatId: chat!.chatId } }
    expect(await findEntries(range, chatContext)).toEqual({ items: [], more: false })
    await expect(findEntries({ ...range, area }, chatContext)).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    expect(await periodSummary({ period: 'day' }, chatContext)).toMatchObject({ upcoming: [], planner: { overdue: [] } })

    await database.update(entries).set({ position: 2 }).where(eq(entries.id, working))
    expect((await plannerCalendar(range, ctx)).days).toEqual([
      { date: range.to, items: [item(id.finished, 'Разметить витрину')] },
    ])
  }))

it('показывает будущее событие и обязательство из таблиц только в «Ближайшем» на Главной', () =>
  withTemporaryDatabase(async (pool) => {
    const ctx = context(pool)
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Мастерская', ref: 'workshop' },
      { op: 'setSectionHome', sectionId: '$workshop', hidden: true },
      { op: 'createCollection', sectionId: '$workshop', name: 'Заказы', ref: 'orders' },
      { op: 'addField', collectionId: '$orders', name: 'Срок', type: 'date', ref: 'due' },
      { op: 'addField', collectionId: '$orders', name: 'Количество', type: 'integer', ref: 'target' },
      { op: 'createCollection', sectionId: '$workshop', name: 'Поставки', ref: 'shipments' },
      { op: 'addField', collectionId: '$shipments', name: 'Когда', type: 'datetime', ref: 'time' },
      { op: 'addField', collectionId: '$shipments', name: 'Количество', type: 'integer', ref: 'quantity' },
      { op: 'addField', collectionId: '$shipments', name: 'Заказ', type: 'link', targetCollectionId: '$orders', ref: 'orderLink' },
      { op: 'setEvent', collectionId: '$shipments', event: { dateFieldId: '$time', valueFieldId: '$quantity' } },
      { op: 'setEvent', collectionId: '$orders', event: { dateFieldId: '$due', valueFieldId: '$target', obligation: { linkFieldId: '$orderLink' } } },
      { op: 'createRecord', collectionId: '$orders', values: { $due: '2030-07-14', $target: 3 }, ref: 'order' },
      { op: 'createRecord', collectionId: '$shipments', values: { $time: '2030-07-14T18:00:00Z', $quantity: 1, $orderLink: '$order' }, ref: 'delivered' },
      { op: 'createRecord', collectionId: '$shipments', values: { $time: '2030-07-14T21:00:00Z', $quantity: 2, $orderLink: '$order' }, ref: 'reserved' },
      { op: 'createRecord', collectionId: '$shipments', values: { $time: '2030-07-14T20:00:00Z', $quantity: 1 }, ref: 'past' },
      { op: 'createRecord', collectionId: '$shipments', values: { $time: '2030-07-14T21:00:00Z', $quantity: 1 }, ref: 'future' },
    ], ctx)

    const calendar = await plannerCalendar({ from: '2030-07-14', to: '2030-07-15' }, ctx)
    expect(calendar).toEqual({ overdue: [], overdueSelection: expect.objectContaining({ today: '2030-07-14' }), days: [], undatedTasks: [] })
    const home = await homeReader(pool, timeZone)(now)
    expect(home.upcoming).toMatchObject([
      { id: refs.order, sectionId: refs.workshop, collectionId: refs.orders, status: 'open', done: '1', reserved: '2' },
      { id: refs.future, sectionId: refs.workshop, collectionId: refs.shipments, status: 'upcoming' },
    ])
  }))

it('на Главной показывает дату записи один раз и обновляет её на границах времени, срока и дня', () =>
  withTemporaryDatabase(async (pool) => {
    const id = { timed: randomUUID(), allDay: randomUUID(), reminder: randomUUID(), point: randomUUID(), quick: randomUUID() }
    await db(pool).insert(entries).values([
      { id: id.timed, title: 'Замер', startAt: '2030-07-14T20:59:59.100Z', endAt: '2030-07-14T20:59:59.500Z', done: false },
      { id: id.allDay, title: 'Отправить макет', startDate: '2030-07-14', done: false },
      { id: id.reminder, title: 'Проверить запас', startDate: '2030-07-15', expiresAt: '2030-07-14T20:59:59.950Z' },
      { id: id.quick, title: 'Номер мастерской', expiresAt: '2030-07-14T20:59:59.975Z' },
      { id: id.point, title: 'Точка наблюдения', startAt: '2030-07-14T20:59:59.800Z' },
      { title: 'Отмечено заранее', startDate: '2030-07-15', done: true, doneAt: now.toISOString() },
    ])

    const home = homeReader(pool, timeZone)
    const start = await home(now)
    expect(start.sections).toEqual([])
    expect(start.upcoming.map(item => item.id)).toEqual([id.allDay, id.timed, id.point, id.reminder])
    expect(start.quickEntries?.map(item => item.id)).toEqual([id.quick])
    expect(start.upcoming.find(item => item.id === id.timed)).toMatchObject({ status: 'upcoming', collectionId: null, entry: { id: id.timed } })
    expect(start.nextChangeAt).toBe('2030-07-14T20:59:59.100Z')

    const at = (offset: number) => home(new Date(now.getTime() + offset))
    const current = await at(100)
    expect(current.upcoming.find(item => item.id === id.timed)?.status).toBe('open')
    expect(current.nextChangeAt).toBe('2030-07-14T20:59:59.501Z')
    expect((await at(500)).upcoming.find(item => item.id === id.timed)?.status).toBe('open')
    const late = await at(501)
    expect(late.upcoming[0]).toMatchObject({ id: id.timed, status: 'overdue', date: '2030-07-14T20:59:59.500Z' })
    expect(late.nextChangeAt).toBe('2030-07-14T20:59:59.800Z')
    const point = await at(800)
    expect(point.upcoming.find(item => item.id === id.point)?.status).toBe('open')
    expect(point.nextChangeAt).toBe('2030-07-14T20:59:59.801Z')
    const pastPoint = await at(801)
    expect(pastPoint.upcoming.some(item => item.id === id.point)).toBe(false)
    expect(pastPoint.nextChangeAt).toBe('2030-07-14T20:59:59.950Z')
    const expired = await at(950)
    expect(expired.upcoming.some(item => item.id === id.reminder)).toBe(false)
    expect(expired.nextChangeAt).toBe('2030-07-14T20:59:59.975Z')
    const expiredQuick = await at(975)
    expect(expiredQuick.quickEntries).toEqual([])
    expect(expiredQuick.nextChangeAt).toBe('2030-07-14T21:00:00.000Z')
    expect((await at(1000)).upcoming.map(item => [item.id, item.status])).toEqual([[id.allDay, 'overdue'], [id.timed, 'overdue']])
  }))

it('отклоняет некорректные границы до запроса к базе', async () => {
  const ctx = context({} as Pool)
  for (const range of [
    { from: '2030-02-29', to: '2030-03-01' },
    { from: '2030-03-02', to: '2030-03-01' },
    { from: '2030-03-01T00:00:00Z', to: '2030-03-02' },
    { from: '2030-03-01', to: '2031-03-02' },
  ]) {
    await expect(plannerCalendar(range, ctx)).rejects.toMatchObject({ code: 'VALIDATION' })
  }
})

it('обновляет «Ближайшее» после повторного автосохранения в той же группе журнала', () =>
  withTemporaryDatabase(async (pool) => {
    const home = homeReader(pool, timeZone)
    const editId = randomUUID()
    const first = await changeEntries([{ op: 'create', title: 'Проверить карту', startDate: '2030-07-14' }], { ...context(pool), editId })
    expect((await home(now)).upcoming).toMatchObject([{ label: 'Проверить карту' }])

    const { id, version } = first.entries[0]!
    const second = await changeEntries([{ op: 'update', id, expectedVersion: version, title: 'Проверить маршрут' }], { ...context(pool), editId })
    expect(second.groupId).not.toBe(first.groupId)
    expect((await home(now)).upcoming).toMatchObject([{ id, label: 'Проверить маршрут' }])
    const third = await changeEntries([{ op: 'update', id, expectedVersion: version + 1, title: 'Проверить путь' }], { ...context(pool), editId })
    expect(third.groupId).toBe(second.groupId)
    expect((await home(now)).upcoming).toMatchObject([{ id, label: 'Проверить путь' }])
  }))

it('показывает переходящий интервал в обоих днях, окончание ровно в полночь только в первом, момент во втором', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs } = await changeEntries([
      { op: 'create', ref: 'day', title: 'День', startDate: '2030-07-14' },
      { op: 'create', ref: 'until', parentId: '$day', title: 'До полуночи', startAt: '2030-07-14T23:00', durationMinutes: 60 },
      { op: 'create', ref: 'through', title: 'Через полночь', startAt: '2030-07-14T23:30', durationMinutes: 60 },
      { op: 'create', ref: 'point', title: 'Начало дня', startAt: '2030-07-15T00:00' },
    ], context(pool))
    const result = await plannerCalendar({ from: '2030-07-14', to: '2030-07-15' }, context(pool))
    expect(result.days.map(day => day.items.map(itemId))).toEqual([
      [refs.day, refs.until, refs.through], [refs.through, refs.point],
    ])
  }))

it('показывает дела в неделе при переводе часов и переносит в просрочку только после местной полуночи', () =>
  withTemporaryDatabase(async (pool) => {
    const timeZone = 'America/New_York'
    const spring = randomUUID()
    const autumn = randomUUID()
    await db(pool).insert(entries).values([
      { id: spring, title: 'Весенняя прогулка', done: false, startAt: '2026-03-08T06:45:00Z', endAt: '2026-03-08T07:15:00Z' },
      { id: autumn, title: 'Ночная выставка', done: false, startAt: '2026-11-01T05:30:00Z', endAt: '2026-11-01T06:30:00Z' },
    ])

    const range = { from: '2026-03-02', to: '2026-03-08' }
    const afterHour = await plannerCalendar(range, { pool, timeZone, now: new Date('2026-03-09T03:59:59Z') })
    expect(afterHour.overdue).toEqual([])
    expect(afterHour.days.map(day => [day.date, day.items.map(itemId)])).toEqual([['2026-03-08', [spring]]])
    const nextDay = { pool, timeZone, now: new Date('2026-03-09T04:00:00Z') }
    const afterDay = await plannerCalendar(range, nextDay)
    expect(afterDay.days).toEqual(afterHour.days)
    expect(afterDay.overdue.map(itemId)).toEqual([spring])
    expect(afterDay.overdueSelection).toEqual((await plannerTasks({}, nextDay)).overdue)

    const repeated = { pool, timeZone, now: new Date('2026-11-02T04:59:59Z') }
    const longer = await plannerCalendar({ from: '2026-10-26', to: '2026-11-01' }, repeated)
    expect(longer.overdue.map(itemId)).toEqual([spring])
    expect(longer.days.map(day => [day.date, day.items.map(itemId)])).toEqual([['2026-11-01', [autumn]]])
    expect((await plannerTasks({}, repeated)).groups.today?.items.map(item => item.id)).toEqual([autumn])
  }))
