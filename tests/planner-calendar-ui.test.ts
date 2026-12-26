import { parseDate } from '@internationalized/date'
import { expect, it } from 'vitest'
import { calendarGrid, calendarPeriod, calendarTime } from '../app/utils/plannerCalendar'
import type { EntryPeriod } from '../shared/planner'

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
  expect(calendarPeriod({ ...period, startAt: null }, time, '2030-07-15')).toBe('до 00:15')
  expect(calendarPeriod({ ...emptyPeriod, startDate: '2030-07-15' }, time, '2030-07-15')).toBe('')
})
