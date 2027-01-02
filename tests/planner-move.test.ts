import { expect, it } from 'vitest'
import type { EntryPeriod } from '../shared/planner'
import { movePeriod, type MoveTarget } from '../shared/planner-move'
import { entryPeriod, shiftedPeriod } from '../server/engine/entry-time'

const moscow = 'Europe/Moscow'
const newYork = 'America/New_York'
const undated = { startDate: null, endDate: null, startAt: null, endAt: null } satisfies EntryPeriod
const days = (startDate: string, endDate: string | null = null): EntryPeriod => ({ ...undated, startDate, endDate })
const hours = (startAt: string, endAt: string | null = null): EntryPeriod => ({ ...undated, startAt, endAt })
const update = { op: 'update', id: 'родитель' } as const

function movedEntry(before: EntryPeriod, target: MoveTarget, timeZone = newYork) {
  return entryPeriod({ ...update, ...movePeriod(before, target, timeZone) }, before, timeZone)
}

it('сдвигает целые дни, назначает одну дату и снимает весь период', () => {
  const before = days('2030-12-30', '2031-01-02')
  expect(movePeriod(before, { kind: 'date', date: '2031-02-27' }, moscow)).toEqual(days('2031-02-27', '2031-03-02'))
  expect(movePeriod(undated, { kind: 'date', date: '2031-02-27' }, moscow)).toEqual(days('2031-02-27'))
  expect(movePeriod(before, { kind: 'undated' }, moscow)).toEqual(undated)
})

it('сохраняет реальную длительность через полночь и точное местное время момента', () => {
  const before = hours('2030-07-14T20:45:32.123Z', '2030-07-14T21:15:32.123Z')
  expect(movePeriod(before, { kind: 'date', date: '2030-07-20' }, moscow))
    .toEqual(hours('2030-07-20T20:45:32.123Z', '2030-07-20T21:15:32.123Z'))
  expect(movePeriod(hours('2030-07-14T21:00:00.000Z'), { kind: 'date', date: '2030-07-20' }, moscow))
    .toEqual(hours('2030-07-19T21:00:00.000Z'))
})

it('переносит на весь день все занятые даты и относит конец в полночь к предыдущему дню', () => {
  const target = { kind: 'allDay', date: '2030-07-20' } as const
  expect(movePeriod(hours('2030-07-14T20:00Z', '2030-07-14T21:00Z'), target, moscow)).toEqual(days('2030-07-20'))
  expect(movePeriod(hours('2030-07-14T20:00Z', '2030-07-15T21:00Z'), target, moscow)).toEqual(days('2030-07-20', '2030-07-21'))
  expect(movePeriod(hours('2030-07-14T20:00Z', '2030-07-15T21:00:00.001Z'), target, moscow)).toEqual(days('2030-07-20', '2030-07-22'))
  expect(movePeriod(hours('2030-07-14T21:00Z'), target, moscow)).toEqual(days('2030-07-20'))
})

it('«Все на сегодня» снимает уже прошедшее время и оставляет час на границе и впереди', () => {
  const target = { kind: 'date', date: '2030-07-20', overdueAt: '2030-07-20T09:00Z' } as const
  expect(movePeriod(hours('2030-07-14T08:59Z', '2030-07-15T21:00Z'), target, moscow))
    .toEqual(days('2030-07-20', '2030-07-21'))
  expect(movePeriod(hours('2030-07-14T09:00Z'), target, moscow)).toEqual(hours('2030-07-20T09:00:00.000Z'))
  expect(movePeriod(hours('2030-07-14T09:15Z'), target, moscow)).toEqual(hours('2030-07-20T09:15:00.000Z'))
})

it.each([
  ['переводе вперёд', '2030-03-09', '2030-03-10', '06:30', '06:30'],
  ['переводе назад', '2030-11-02', '2030-11-03', '05:30', '05:30'],
  ['весенней смене смещения начала', '2030-03-09', '2030-03-10', '14:00', '13:00'],
  ['осенней смене смещения начала', '2030-11-02', '2030-11-03', '13:00', '14:00'],
])('при %s сохраняет местное начало и фактическую длительность в обе стороны', (_name, from, to, oldTime, newTime) => {
  const period = (day: string, start: string) => {
    const instant = Date.parse(`${day}T${start}Z`)
    return hours(new Date(instant).toISOString(), new Date(instant + 45 * 60_000).toISOString())
  }
  const before = period(from, oldTime)
  const after = period(to, newTime)
  expect(movePeriod(before, { kind: 'date', date: to }, newYork)).toEqual(after)
  expect(movePeriod(after, { kind: 'date', date: from }, newYork)).toEqual(before)
  expect(entryPeriod({ ...update, shiftDays: 1 }, before, newYork)).toEqual({ period: after, shift: { days: 1 } })
  expect(entryPeriod({ ...update, shiftDays: -1 }, after, newYork)).toEqual({ period: before, shift: { days: -1 } })
  expect(entryPeriod({ ...update, startAt: after.startAt }, before, newYork)).toEqual({ period: after, shift: { days: 1 } })
})

it('отклоняет отсутствующий местный час, а прошедшее начало без доступного часа переносит на весь день', () => {
  const before = hours('2030-03-09T07:30:00.000Z')
  const target = { kind: 'date', date: '2030-03-10' } as const
  expect(() => movePeriod(before, target, newYork)).toThrow('такого местного времени нет')
  expect(movePeriod(before, { ...target, overdueAt: '2030-03-10T07:00:00.000Z' }, newYork)).toEqual(days('2030-03-10'))
  expect(() => shiftedPeriod(before, { days: 1 }, newYork)).toThrow('такого местного времени нет')
})

it('при переносе в сетку назначает час и сохраняет абсолютное время в обоих повторившихся часах', () => {
  const later = { kind: 'time', startAt: '2030-11-03T01:30-05:00' } as const
  expect(movePeriod(undated, later, newYork)).toEqual(hours('2030-11-03T06:30:00.000Z', '2030-11-03T07:30:00.000Z'))
  expect(movePeriod(days('2030-11-01'), later, newYork)).toEqual(hours('2030-11-03T06:30:00.000Z', '2030-11-03T07:30:00.000Z'))
  const first = movePeriod(hours('2030-11-02T05:30Z'), { kind: 'time', startAt: '2030-11-03T01:30-04:00' }, newYork)
  expect(first).toEqual(hours('2030-11-03T05:30:00.000Z'))
  expect(movePeriod(first, later, newYork)).toEqual(hours('2030-11-03T06:30:00.000Z'))
  expect(movePeriod(hours('2030-11-03T06:30:00.000Z'), { kind: 'date', date: '2030-11-03' }, newYork))
    .toEqual(hours('2030-11-03T06:30:00.000Z'))
})

it('меняет только конец и оставляет минимум 15 фактических минут', () => {
  const before = hours('2030-03-10T06:55:00.000Z', '2030-03-10T07:40:00.000Z')
  expect(movedEntry(before, { kind: 'resize', endAt: '2030-03-10T03:00-04:00' }))
    .toEqual({ period: hours('2030-03-10T06:55:00.000Z', '2030-03-10T07:10:00.000Z'), shift: undefined })
  expect(movedEntry(before, { kind: 'resize', endAt: '2030-03-11T00:15-04:00' }))
    .toEqual({ period: hours('2030-03-10T06:55:00.000Z', '2030-03-11T04:15:00.000Z'), shift: undefined })
})

it('отклоняет даты за пределами календаря и время без смещения', () => {
  expect(() => movePeriod(undated, { kind: 'date', date: '2030-02-30' }, moscow)).toThrow('корректную дату')
  expect(() => movePeriod(days('2030-07-14', '2030-07-15'), { kind: 'date', date: '9999-12-31' }, moscow))
    .toThrow('за пределы календаря')
  expect(() => movePeriod(undated, { kind: 'time', startAt: '2030-07-14T12:00' }, moscow)).toThrow('со смещением')
  expect(() => movePeriod(undated, { kind: 'time', startAt: '9999-12-31T23:30Z' }, 'UTC')).toThrow('за пределы календаря')
})

it.each([
  ['2030-03-09', '2030-03-10', '06:30', '07:15', '06:45', '07:05'],
  ['2030-11-02', '2030-11-03', '05:30', '06:15', '05:45', '06:05'],
])('при календарном сдвиге с %s сохраняет начало и длительность подзаписей', (from, to, start, end, childStart, childEnd) => {
  const periodOn = (day: string, startTime: string, endTime: string) => hours(`${day}T${startTime}:00.000Z`, `${day}T${endTime}:00.000Z`)
  const before = periodOn(from, start, end)
  const child = periodOn(from, childStart, childEnd)
  const { period, shift } = movedEntry(before, { kind: 'date', date: to })
  expect(period).toEqual(periodOn(to, start, end))
  expect(shift).toEqual({ days: 1 })
  const moved = shiftedPeriod(child, shift!, newYork)
  expect(moved).toEqual(periodOn(to, childStart, childEnd))
  const back = movedEntry(period, { kind: 'date', date: from })
  expect(back).toEqual({ period: before, shift: { days: -1 } })
  expect(shiftedPeriod(moved, back.shift!, newYork)).toEqual(child)
})

it('при смене вида даты сдвигает потомков на разницу дней, при снятии даты оставляет их время', () => {
  const before = days('2030-03-09')
  const child = hours('2030-03-09T14:15:00.000Z')
  const toTime = movedEntry(before, { kind: 'time', startAt: '2030-03-10T09:00-04:00' })
  expect(toTime.shift).toEqual({ days: 1 })
  const moved = shiftedPeriod(child, toTime.shift!, newYork)
  expect(moved).toEqual(hours('2030-03-10T13:15:00.000Z'))
  const toDay = movedEntry(toTime.period, { kind: 'allDay', date: '2030-03-09' })
  expect(toDay).toEqual({ period: before, shift: { days: -1 } })
  expect(shiftedPeriod(moved, toDay.shift!, newYork)).toEqual(child)
  expect(movedEntry(toTime.period, { kind: 'allDay', date: '2030-03-10' }).shift).toBeUndefined()
  expect(movedEntry(toTime.period, { kind: 'undated' })).toEqual({ period: undated, shift: undefined })
})

it('распознаёт сдвиг по часам, даже если исходного местного часа больше нет', () => {
  const before = hours('2030-03-09T07:10:00.000Z', '2030-03-09T08:10:00.000Z')
  const { shift } = movedEntry(before, { kind: 'time', startAt: '2030-03-10T03:10-04:00' })
  expect(shift).toEqual({ days: 1, elapsed: 86_400_000 })
  expect(shiftedPeriod(hours('2030-03-09T07:30:00.000Z'), shift!, newYork))
    .toEqual(hours('2030-03-10T07:30:00.000Z'))
})
