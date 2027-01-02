import { expect, it } from 'vitest'
import { plannerDropPeriod } from '../app/utils/plannerDrop'
import type { EntryPeriod } from '../shared/planner'

const noDate: EntryPeriod = { startDate: null, endDate: null, startAt: null, endAt: null }
const timed = (startAt: string, endAt: string | null = null) => ({ ...noDate, startAt, endAt })
const slot = (at: string) => ({ kind: 'slot', at: Date.parse(at) } as const)

it('округляет место в сетке до четверти часа и даёт делу без даты один час', () => {
  expect(plannerDropPeriod(noDate, slot('2030-07-14T10:21Z'), 'UTC', false))
    .toEqual(timed('2030-07-14T10:15:00.000Z', '2030-07-14T11:15:00.000Z'))
})

it('сдвигает весь интервал при захвате продолжения через полночь', () => {
  const entry = timed('2030-07-14T23:30Z', '2030-07-15T01:00Z')
  const grab = Date.parse('2030-07-15T00:15Z')
  expect(plannerDropPeriod(entry, slot('2030-07-16T00:30Z'), 'UTC', false, grab))
    .toEqual(timed('2030-07-15T23:45:00.000Z', '2030-07-16T01:15:00.000Z'))
})

it('различает два повтора одного часа и сохраняет фактическую длительность', () => {
  const entry = timed('2030-11-03T05:30Z', '2030-11-03T05:45Z')
  const grab = Date.parse('2030-11-03T05:35Z')
  expect(plannerDropPeriod(entry, slot('2030-11-03T06:35Z'), 'America/New_York', false, grab))
    .toEqual(timed('2030-11-03T06:30:00.000Z', '2030-11-03T06:45:00.000Z'))
})

it('оставляет начало на месте и ограничивает длину интервала снизу', () => {
  const entry = timed('2030-07-14T23:45Z', '2030-07-15T01:00Z')
  const grab = Date.parse('2030-07-15T00:55Z')
  expect(plannerDropPeriod(entry, slot('2030-07-15T00:10Z'), 'UTC', true, grab))
    .toEqual(timed(entry.startAt, '2030-07-15T00:15:00.000Z'))
  expect(plannerDropPeriod(entry, slot('2030-07-14T23:45Z'), 'UTC', true, grab))
    .toEqual(timed(entry.startAt, '2030-07-15T00:00:00.000Z'))
  expect(plannerDropPeriod(entry, { kind: 'date', date: '2030-07-14' }, 'UTC', true, grab)).toBeUndefined()
})

it('игнорирует перенос на прежнюю дату, прежний слот и горизонтальный сдвиг хвата', () => {
  const entry = timed('2030-07-14T10:02Z', '2030-07-14T10:09Z')
  const grab = Date.parse('2030-07-14T10:08Z')
  const target = slot('2030-07-14T10:08Z')
  expect(plannerDropPeriod(entry, target, 'UTC', false, grab)).toBeUndefined()
  expect(plannerDropPeriod(entry, target, 'UTC', true, grab)).toBeUndefined()
  expect(plannerDropPeriod(entry, { kind: 'date', date: '2030-07-14' }, 'UTC', false)).toBeUndefined()
  expect(plannerDropPeriod(timed('2030-07-14T10:00Z'), slot('2030-07-14T10:03Z'), 'UTC', false)).toBeUndefined()
})

it('отклоняет перенос на дату, в которой местное время отсутствует', () => {
  const entry = timed('2030-03-09T07:30Z')
  expect(() => plannerDropPeriod(entry, { kind: 'date', date: '2030-03-10' }, 'America/New_York', false))
    .toThrow('такого местного времени нет')
})
