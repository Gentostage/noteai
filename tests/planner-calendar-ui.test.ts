import { parseDate } from '@internationalized/date'
import { expect, it } from 'vitest'
import { calendarGrid, calendarPeriod, calendarTime } from '../app/utils/plannerCalendar'
import { layoutPlannerDay, plannerDayBounds, plannerDaySlots } from '../app/utils/plannerDay'
import type { EntryPeriod } from '../shared/planner'
import type { PlannerCalendarEntry } from '../shared/planner-calendar'

const emptyPeriod: EntryPeriod = { startDate: null, endDate: null, startAt: null, endAt: null }

it('показывает месяц и неделю с понедельника, включая видимые даты соседнего года', () => {
  const day = parseDate('2030-12-29')
  const month = calendarGrid(day, true)
  const week = calendarGrid(day, false)
  expect(month.first.toString()).toBe('2030-11-25')
  expect(month.last.toString()).toBe('2031-01-05')
  expect(month.weeks).toHaveLength(6)
  expect(week.weeks.map(dates => dates.map(date => date.toString()))).toEqual([
    ['2030-12-23', '2030-12-24', '2030-12-25', '2030-12-26', '2030-12-27', '2030-12-28', '2030-12-29'],
  ])
})

it('форматирует период через местную полночь и срок только с временем конца', () => {
  const time = calendarTime('Europe/Moscow')
  const period = { ...emptyPeriod, startAt: '2030-07-14T20:30:00Z', endAt: '2030-07-14T21:15:00Z' }
  const range = calendarPeriod(period, time, '2030-07-14')
  expect(range).toMatch(/14\s+июл\.,\s+23:30/)
  expect(range).toMatch(/15\s+июл\.,\s+00:15/)
  expect(calendarPeriod({ ...period, endAt: '2030-07-14T20:45:00Z' }, time)).toMatch(/23:30–23:45$/)
  expect(calendarPeriod({ ...period, startAt: null }, time, '2030-07-15')).toBe('до 00:15')
  expect(calendarPeriod({ ...emptyPeriod, startDate: '2030-07-15' }, time, '2030-07-15')).toBe('')
})

const timeZone = 'Europe/Moscow'
const key = '2030-07-14'
const day = parseDate(key)

function item(id: string, period: Partial<EntryPeriod>, parentId: string | null = null): PlannerCalendarEntry {
  return {
    kind: 'entry', contextLabel: parentId,
    entry: { ...emptyPeriod, ...period, id, parentId, area: 'planner', folder: false, updatedAt: key, title: id, done: null, preview: '', labelSectionId: null,
      position: 0, expiresAt: null, version: 1, childCount: 0, taskCount: 0, doneCount: 0 },
  }
}

function timed(id: string, start: string, end?: string, parentId?: string) {
  return item(id, { startAt: `${key}T${start}:00+03:00`, endAt: end ? `${key}T${end}:00+03:00` : null }, parentId)
}

function layout(items: PlannerCalendarEntry[], selected = day) {
  return layoutPlannerDay(items, selected.toString(), timeZone, plannerDayBounds(selected, timeZone))
}

it('показывает границы дня в поясе приложения и создаёт интервал на час, включая последнее время дня', () => {
  const slots = plannerDaySlots(plannerDayBounds(day, timeZone), timeZone)
  expect(slots).toHaveLength(24)
  expect(slots[10]).toMatchObject({ label: '10:00', start: 600, duration: 60,
    startAt: '2030-07-14T07:00:00.000Z', endAt: '2030-07-14T08:00:00.000Z' })
  expect(slots.at(-1)).toMatchObject({ label: '23:00', startAt: '2030-07-14T20:00:00.000Z', endAt: '2030-07-14T21:00:00.000Z' })
})

it('пропускает несуществующий час и различает повторяющиеся часы по смещению', () => {
  const zone = 'America/New_York'
  const spring = plannerDaySlots(plannerDayBounds(parseDate('2027-03-14'), zone), zone)
  expect(spring).toHaveLength(23)
  expect(spring.slice(0, 3).map(slot => slot.label)).toEqual(['00:00', '01:00', '03:00'])
  expect(spring[1]).toMatchObject({ startAt: '2027-03-14T06:00:00.000Z', endAt: '2027-03-14T07:00:00.000Z' })

  const fall = plannerDaySlots(plannerDayBounds(parseDate('2027-11-07'), zone), zone)
  expect(fall).toHaveLength(25)
  expect(fall.slice(1, 3)).toMatchObject([
    { label: '01:00', start: 60, startAt: '2027-11-07T05:00:00.000Z', endAt: '2027-11-07T06:00:00.000Z' },
    { label: '01:00', start: 120, startAt: '2027-11-07T06:00:00.000Z', endAt: '2027-11-07T07:00:00.000Z' },
  ])
  expect(fall[1]?.offsetLabel).toBeTruthy()
  expect(fall[2]?.offsetLabel).toBeTruthy()
  expect(fall[1]?.offsetLabel).not.toBe(fall[2]?.offsetLabel)
})

it('совмещает шкалу и события при переводе часов на полчаса', () => {
  const zone = 'Australia/Lord_Howe'
  const date = '2027-10-03'
  const bounds = plannerDayBounds(parseDate(date), zone)
  const slots = plannerDaySlots(bounds, zone)
  expect(slots.slice(0, 4).map(({ label, start, duration }) => [label, start, duration])).toEqual([
    ['00:00', 0, 60], ['01:00', 60, 60], ['02:30', 120, 30], ['03:00', 150, 60],
  ])
  const event = item('После перевода часов', { startAt: '2027-10-03T02:45:00+11:00', endAt: '2027-10-03T03:30:00+11:00' })
  expect(layoutPlannerDay([event], date, zone, bounds).events).toMatchObject([{ start: 135, duration: 45 }])
})

it('показывает прямые подзаписи внутри родителя и сохраняет старые записи вне его границ', () => {
  const parent = timed('Переезд', '10:00', '14:00')
  const child = timed('Погрузка', '10:30', '12:00', parent.entry.id)
  const grandchild = timed('Коробки', '11:00', '11:30', child.entry.id)
  const previous = timed('Старое время', '09:30', '10:15', parent.entry.id)
  const endpoint = timed('Передать ключи', '14:00', undefined, parent.entry.id)
  const { events } = layout([grandchild, child, previous, endpoint, parent])
  expect(events).toMatchObject([
    { item: previous, level: 1, start: 570, duration: 45, column: 0, columns: 2, children: [] },
    { item: parent, level: 1, start: 600, duration: 240, column: 1, columns: 2, children: [
      { item: child, level: 2, start: 630, duration: 90, column: 0, columns: 1, children: [] },
      { item: endpoint, level: 2, start: 840, duration: 0, point: true, column: 0, columns: 1, children: [] },
    ] },
  ])
})

it('кладёт пересечения рядом, использует освободившуюся колонку и возвращает всю ширину отдельной записи', () => {
  const events = layout([
    timed('Выставка', '10:00', '11:00'), timed('Встреча', '10:30', '11:30'),
    timed('Звонок', '11:00'), timed('Доставка', '11:15'), timed('Консультация', '11:45', '12:00'),
  ]).events
  expect(events.map(({ column, columns, point }) => [column, columns, point])).toEqual([
    [0, 3, false], [1, 3, false], [0, 3, true], [2, 3, true], [0, 1, false],
  ])
})

it('делит интервал по местной полуночи и включает точку на полуночи только в следующий день', () => {
  const tomorrow = day.add({ days: 1 })
  const crossing = item('Ночная смена', { startAt: '2030-07-14T20:30:00Z', endAt: '2030-07-14T21:15:00Z' })
  const ends = item('До полуночи', { startAt: '2030-07-14T20:00:00Z', endAt: '2030-07-14T21:00:00Z' })
  const point = item('В полночь', { startAt: '2030-07-14T21:00:00Z' })
  expect(layout([crossing, ends, point]).events).toMatchObject([
    { item: ends, start: 1380, duration: 60, point: false }, { item: crossing, start: 1410, duration: 30, point: false },
  ])
  expect(layout([crossing, ends, point], tomorrow).events).toMatchObject([
    { item: crossing, start: 0, duration: 15, point: false }, { item: point, start: 0, duration: 0, point: true },
  ])
})

it('отделяет события на весь день и сохраняет уровень записи с временем под родителем на весь день', () => {
  const parent = item('Выставка', { startDate: '2030-07-13', endDate: '2030-07-15' })
  const child = item('Стенд', { startDate: key }, parent.entry.id)
  const appointment = timed('Монтаж', '05:30', '07:00', parent.entry.id)
  const midnight = item('Завершение выставки', {
    startAt: '2030-07-15T20:00:00Z', endAt: '2030-07-15T21:00:00Z',
  }, parent.entry.id)
  const previous = item('Прибытие', { startDate: '2030-07-12', endDate: key }, parent.entry.id)
  const { allDay, allDayChildren, events } = layout([parent, child, appointment, previous, midnight])
  expect(allDay).toEqual([parent, previous])
  expect(allDayChildren.get(parent.entry.id)).toEqual([child])
  expect(events).toMatchObject([{ item: appointment, level: 2, start: 330, duration: 90 }])
  expect(layout([parent, midnight], day.add({ days: 1 })).events).toMatchObject([
    { item: midnight, level: 2, start: 1380, duration: 60 },
  ])
})

it('сохраняет каждую из 5 000 пересекающихся записей', () => {
  const items = Array.from({ length: 5_000 }, (_, index) => timed(`Запись ${index}`, '11:00'))
  const events = layout(items).events
  expect(events).toHaveLength(items.length)
  expect(new Set(events.map(event => event.column)).size).toBe(items.length)
  expect(events.at(-1)?.columns).toBe(items.length)
})
