import { expect, it } from 'vitest'
import { plannerInstant, plannerLocalTime } from '../app/utils/plannerDates'

it('показывает следующий календарный день при окончании после полуночи', () => {
  const zone = 'Asia/Kathmandu'
  const start = plannerInstant({ day: '2027-01-12', time: '23:45' }, zone)!
  expect(new Date(start).toISOString()).toBe('2027-01-12T18:00:00.000Z')
  expect(plannerLocalTime(start + 30 * 60_000, zone)).toMatchObject({ day: '2027-01-13', time: '00:15' })
  expect(plannerInstant({ day: '', time: '00:15' }, zone, '2027-01-13')).toBe(start + 30 * 60_000)
})

it('сохраняет точный момент в повторившемся часу и не подменяет локальное время при переводе часов', () => {
  const zone = 'America/New_York'
  const first = Date.parse('2026-11-01T05:30:18.245Z')
  const last = first + 60 * 60_000
  const localStart = plannerLocalTime(first, zone)
  const localEnd = plannerLocalTime(last, zone)
  const repeated = { day: '2026-11-01', time: '01:30' }
  expect(localStart).toMatchObject(repeated)
  expect(localEnd).toMatchObject(repeated)
  expect(plannerInstant(localStart, zone)).toBe(first)
  expect(plannerInstant(localEnd, zone)).toBe(last)
  expect(plannerInstant(repeated, zone)).toBeNull()
  expect(plannerInstant({ day: '2026-03-08', time: '02:30' }, zone)).toBeNull()
  const before = Date.parse('2026-03-08T06:45:00.000Z')
  expect(plannerLocalTime(before + 30 * 60_000, zone)).toMatchObject({ day: '2026-03-08', time: '03:15' })
})
