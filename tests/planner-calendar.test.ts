import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import type { PlannerCalendarItem } from '../shared/planner-calendar'
import { db } from '../server/db'
import { chats, entries } from '../server/db/schema'
import { applyPlan, changeEntries } from '../server/engine'
import { homeReader } from '../server/engine/home'
import { plannerCalendar } from '../server/engine/planner-calendar'
import { upcoming } from '../server/engine/upcoming'
import { withTemporaryDatabase } from './temp-db'

const timeZone = 'Europe/Moscow'
const now = new Date('2030-07-14T20:59:59Z')
const context = (pool: Pool) => ({ pool, timeZone, now, source: 'Тест ежедневника', clientId: randomUUID() })
const itemId = (item: PlannerCalendarItem) => item.kind === 'entry' ? item.entry.id : item.id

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

    const result = await plannerCalendar({ from: '2030-07-13', to: '2030-07-15' }, ctx)
    expect(result.overdue.map(itemId)).toEqual([id.late])
    expect(result.days.map(({ date, items }) => [date, items.map(itemId)])).toEqual([
      ['2030-07-13', expect.arrayContaining([id.parent, id.checked])],
      ['2030-07-14', [id.parent, id.interval]],
      ['2030-07-15', [id.parent, id.interval, id.appointment]],
    ])
    expect(result.days[2]!.items).toMatchObject([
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

it('читает прошлые события по ролям с исходными ID и показывает обязательство без отдельных исполнений', () =>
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
      { op: 'createSection', name: 'Репетиции', ref: 'music' },
      { op: 'createCollection', sectionId: '$music', name: 'Встречи', ref: 'meetings' },
      { op: 'addField', collectionId: '$meetings', name: 'Дата', type: 'date', ref: 'day' },
      { op: 'setEvent', collectionId: '$meetings', event: { dateFieldId: '$day' } },
      { op: 'createRecord', collectionId: '$meetings', values: { $day: '2030-07-15' }, ref: 'meeting' },
    ], ctx)

    const range = { from: '2030-07-14', to: '2030-07-15' }
    const { days, overdue } = await plannerCalendar(range, ctx)
    expect(overdue).toEqual([])
    expect(days).toMatchObject([
      { date: '2030-07-14', items: [
        { kind: 'event', id: refs.order, sectionId: refs.workshop, collectionId: refs.orders, sectionName: 'Мастерская', done: '1', reserved: '2' },
        { kind: 'event', id: refs.past, sectionId: refs.workshop, collectionId: refs.shipments, sectionName: 'Мастерская' },
      ] },
      { date: '2030-07-15', items: [
        { kind: 'event', id: refs.meeting, sectionId: refs.music, collectionId: refs.meetings, sectionName: 'Репетиции' },
        { kind: 'event', id: refs.future, collectionId: refs.shipments },
      ] },
    ])
    const after = await plannerCalendar(range, { ...ctx, now: new Date('2030-07-14T21:00:00Z') })
    expect(after.days[0]!.items[0]).toMatchObject({ id: refs.order, status: 'completed', done: '3', reserved: '0' })

    const [chat] = await db(pool).insert(chats).values({ sectionId: refs.music, title: 'Тест области чата' }).returning()
    const scoped = await upcoming({}, { ...ctx, scope: { chatId: chat!.id, sectionId: refs.music! } })
    expect(scoped.items.map(item => item.id)).toEqual([refs.meeting])
    expect(scoped.items[0]).not.toHaveProperty('day')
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
    expect(second.groupId).toBe(first.groupId)
    expect((await home(now)).upcoming).toMatchObject([{ id, label: 'Проверить маршрут' }])
  }))
