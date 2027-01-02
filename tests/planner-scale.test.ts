import { expect, it } from 'vitest'
import { plannerPeriodRect, plannerScale } from '../app/utils/plannerScale'

const timed = (startAt: string, endAt: string | null = null) => ({ startDate: null, endDate: null, startAt, endAt })

it('выравнивает местные часы соседних дней, оставляя несуществующий час без слота', () => {
  const scale = plannerScale(['2027-03-13', '2027-03-14', '2027-03-15'], 'America/New_York')
  const before = scale.days.get('2027-03-13')!
  const changed = scale.days.get('2027-03-14')!
  const after = scale.days.get('2027-03-15')!

  expect(scale.minutes).toBe(1440)
  expect(scale.labels).toContainEqual({ label: '02:00', top: 120 })
  expect(before.slots).toHaveLength(24)
  expect(after.slots).toHaveLength(24)
  expect(changed.slots).toHaveLength(23)
  expect(changed.gaps).toEqual([{ top: 120, duration: 60 }])
  expect(changed.slots.some(slot => slot.label === '02:00')).toBe(false)
  expect(changed.slots[2]).toMatchObject({ label: '03:00', top: 180, startAt: '2027-03-14T07:00:00.000Z' })
  expect([before, changed, after].map(day => day.slots.find(slot => slot.label === '09:00')?.top)).toEqual([540, 540, 540])

  expect(changed.topAt(120, 'end')).toBe(120)
  expect(changed.topAt(120)).toBe(180)
  expect(changed.topAt(135)).toBe(195)
  expect(plannerPeriodRect(changed, timed('2027-03-14T06:30Z', '2027-03-14T07:00Z'))).toEqual({ top: 66, height: 22 })
  expect(plannerPeriodRect(changed, timed('2027-03-14T06:30Z', '2027-03-14T07:30Z'))).toEqual({ top: 66, height: 88 })
})

it('показывает оба повторившихся часа и сохраняет положение последующих часов во всех колонках', () => {
  const scale = plannerScale(['2027-11-06', '2027-11-07', '2027-11-08'], 'America/New_York')
  const before = scale.days.get('2027-11-06')!
  const changed = scale.days.get('2027-11-07')!
  const after = scale.days.get('2027-11-08')!

  expect(scale.minutes).toBe(1500)
  expect(scale.labels.filter(label => label.label === '01:00').map(label => label.top)).toEqual([60, 120])
  const repetitions = changed.slots.filter(slot => slot.label === '01:00')
  expect(repetitions).toMatchObject([
    { top: 60, duration: 60, startAt: '2027-11-07T05:00:00.000Z', endAt: '2027-11-07T06:00:00.000Z' },
    { top: 120, duration: 60, startAt: '2027-11-07T06:00:00.000Z', endAt: '2027-11-07T07:00:00.000Z' },
  ])
  expect(repetitions.map(slot => slot.offsetLabel)).toEqual([expect.any(String), expect.any(String)])
  expect(repetitions[0]?.offsetLabel).not.toBe(repetitions[1]?.offsetLabel)
  expect(changed.gaps).toEqual([])
  expect(before.gaps).toEqual([{ top: 120, duration: 60 }])
  expect(after.gaps).toEqual(before.gaps)
  expect([before, changed, after].map(day => day.slots.find(slot => slot.label === '02:00')?.top)).toEqual([180, 180, 180])

  expect(before.topAt(120, 'end')).toBe(120)
  expect(before.topAt(120)).toBe(180)
  expect(changed.topAt(75)).toBe(75)
  expect(changed.topAt(135)).toBe(135)
  expect(plannerPeriodRect(changed, timed('2027-11-07T06:15Z', '2027-11-07T06:45Z'))).toEqual({ top: 99, height: 22 })
})

it('оставляет неактивными только пропущенные полчаса и ставит событие на правильные отметки', () => {
  const scale = plannerScale(['2027-10-02', '2027-10-03'], 'Australia/Lord_Howe')
  const before = scale.days.get('2027-10-02')!
  const changed = scale.days.get('2027-10-03')!

  expect(changed.gaps).toEqual([{ top: 120, duration: 30 }])
  expect(changed.slots[2]).toMatchObject({ label: '02:30', top: 150, duration: 30, startAt: '2027-10-02T15:30:00.000Z' })
  expect(before.slots[3]?.top).toBe(180)
  expect(changed.slots[3]?.top).toBe(180)
  expect(changed.topAt(135)).toBe(165)
  expect(changed.topAt(180, 'end')).toBe(210)
})

it('добавляет отдельные 30 минут для второго вхождения и сохраняет оба абсолютных времени', () => {
  const scale = plannerScale(['2027-04-03', '2027-04-04'], 'Australia/Lord_Howe')
  const before = scale.days.get('2027-04-03')!
  const changed = scale.days.get('2027-04-04')!

  expect(scale.minutes).toBe(1470)
  expect(before.gaps).toEqual([{ top: 120, duration: 30 }])
  expect(changed.gaps).toEqual([])
  expect(changed.slots.slice(1, 4)).toMatchObject([
    { label: '01:00', top: 60, duration: 60, startAt: '2027-04-03T14:00:00.000Z', offsetLabel: expect.any(String) },
    { label: '01:30', top: 120, duration: 30, startAt: '2027-04-03T15:00:00.000Z', offsetLabel: expect.any(String) },
    { label: '02:00', top: 150, duration: 60, startAt: '2027-04-03T15:30:00.000Z' },
  ])
  expect(changed.slots[1]?.offsetLabel).not.toBe(changed.slots[2]?.offsetLabel)
  expect(changed.topAt(105)).toBe(105)
  expect(changed.topAt(135)).toBe(135)
  expect(before.topAt(135)).toBe(165)
})

it('показывает в каждой колонке только часть периода до или после полуночи', () => {
  const days = plannerScale(['2027-01-02', '2027-01-03', '2027-01-04'], 'UTC').days
  const first = days.get('2027-01-02')!
  const next = days.get('2027-01-03')!
  const period = timed('2027-01-02T23:30Z', '2027-01-03T01:15Z')

  expect(plannerPeriodRect(first, period)).toEqual({ top: 1034, height: 22 })
  expect(plannerPeriodRect(next, period)).toEqual({ top: 0, height: 55 })
  expect(plannerPeriodRect(days.get('2027-01-04')!, period)).toBeUndefined()
  expect(plannerPeriodRect(next, timed(period.startAt, '2027-01-03T00:00Z'))).toBeUndefined()
  expect(plannerPeriodRect(first, timed('2027-01-03T00:00Z'))).toBeUndefined()
  expect(plannerPeriodRect(next, timed('2027-01-03T00:00Z'))).toEqual({ top: 0, height: 22 })
})
