import { expect, it } from 'vitest'
import { goalPeriods, localDay } from '../server/engine/goal-period'
import { goalPeriodSchema } from '../shared/goal-period'

it('определяет день в часовом поясе пользователя на границе даты UTC', () => {
  const now = new Date('2030-12-31T21:00:00Z')
  expect(localDay('Europe/Moscow', now)).toBe('2031-01-01')
  expect(goalPeriods('day', 'Europe/Moscow', now, 2)).toEqual([
    { from: '2031-01-01', to: '2031-01-01', daysLeft: 1 },
    { from: '2030-12-31', to: '2030-12-31' },
  ])
  expect(goalPeriods('day', 'UTC', now)).toEqual([{ from: '2030-12-31', to: '2030-12-31', daysLeft: 1 }])
})

it('начинает неделю в понедельник и сохраняет границы при смене года', () => {
  const now = new Date('2031-01-01T10:00:00Z')
  expect(goalPeriods('week', 'UTC', now, 5)).toEqual([
    { from: '2030-12-30', to: '2031-01-05', daysLeft: 5 },
    { from: '2030-12-23', to: '2030-12-29' },
    { from: '2030-12-16', to: '2030-12-22' },
    { from: '2030-12-09', to: '2030-12-15' },
    { from: '2030-12-02', to: '2030-12-08' },
  ])
})

it.each([
  ['2027-03-13T23:30:00Z', '2027-03-08', '2027-03-14'],
  ['2027-11-06T23:30:00Z', '2027-11-01', '2027-11-07'],
])('считает оставшиеся календарные дни при переводе часов %s', (instant, from, to) => {
  const now = new Date(instant)
  expect(goalPeriods('week', 'America/New_York', now)).toEqual([{ from, to, daysLeft: 2 }])
})

it('возвращает фактические границы месяцев, в том числе високосного февраля', () => {
  const now = new Date('2032-03-21T12:00:00Z')
  expect(goalPeriods('month', 'UTC', now, 5)).toEqual([
    { from: '2032-03-01', to: '2032-03-31', daysLeft: 11 },
    { from: '2032-02-01', to: '2032-02-29' },
    { from: '2032-01-01', to: '2032-01-31' },
    { from: '2031-12-01', to: '2031-12-31' },
    { from: '2031-11-01', to: '2031-11-30' },
  ])
  expect(goalPeriods('month', 'UTC', new Date('2031-02-28T12:00:00Z'))).toEqual([
    { from: '2031-02-01', to: '2031-02-28', daysLeft: 1 },
  ])
})

it('начинает локальный високосный год даже до полуночи UTC', () => {
  const now = new Date('2031-12-31T21:05:00Z')
  expect(goalPeriods('year', 'Europe/Moscow', now, 2)).toEqual([
    { from: '2032-01-01', to: '2032-12-31', daysLeft: 366 },
    { from: '2031-01-01', to: '2031-12-31' },
  ])
})

it('возвращает одну запись для произвольного периода и для цели без срока', () => {
  const now = new Date('2031-01-21T12:00:00Z')
  const current = { from: '2031-01-10', to: '2031-01-31' }
  const future = { from: '2031-02-10', to: '2031-02-12' }
  const past = { from: '2031-01-10', to: '2031-01-20' }
  const singleDay = { from: '2031-01-21', to: '2031-01-21' }
  expect(goalPeriods(current, 'UTC', now, 5)).toEqual([{ ...current, daysLeft: 11 }])
  expect(goalPeriods(future, 'UTC', now, 5)).toEqual([{ ...future, daysLeft: 3 }])
  expect(goalPeriods(past, 'UTC', now, 5)).toEqual([past])
  expect(goalPeriods(singleDay, 'UTC', now)).toEqual([{ ...singleDay, daysLeft: 1 }])
  expect(goalPeriods('all', 'UTC', now, 5)).toEqual([{}])
})

it('проверяет даты и порядок включительных границ периода', () => {
  const valid = { from: '2032-02-29', to: '2032-02-29' }
  expect(goalPeriodSchema.parse(valid)).toEqual(valid)
  expect(goalPeriodSchema.safeParse({ ...valid, from: '2031-02-29' }).success).toBe(false)
  expect(goalPeriodSchema.safeParse({ ...valid, from: '0000-01-01' }).success).toBe(false)
  expect(goalPeriodSchema.safeParse({ ...valid, from: '2032-03-01' }).success).toBe(false)
  expect(goalPeriodSchema.safeParse({ from: '2032-2-29', to: valid.to }).success).toBe(false)
  expect(goalPeriodSchema.safeParse({ ...valid, to: '2032-02-29T12:00:00Z' }).success).toBe(false)
  expect(goalPeriodSchema.safeParse({ from: valid.from }).success).toBe(false)
  expect(goalPeriodSchema.safeParse({ ...valid, limit: 5 }).success).toBe(false)
  expect(goalPeriodSchema.safeParse('quarter').success).toBe(false)
})
