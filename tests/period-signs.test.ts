import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { periodReport } from '../server/assistant/period-report'
import { applyPlan, periodSummary, runQuery } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const currentDay = '2032-03-16'
const previousDay = '2032-03-15'
const calendar = { pool, timeZone: 'Europe/Moscow', now: new Date(`${currentDay}T08:30:00Z`) }
const context = () => ({ ...calendar, clientId: randomUUID(), source: 'Пробный период' })
const money = (amount: string, currency: string) => ({ amount, currency })

it('сохраняет оба знака при нулевой разности и оставляет обычный итог таблицы', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Замеры', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Измерения', ref: 'records' },
    { op: 'addField', collectionId: '$records', name: 'День', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$records', name: 'Изменение', type: 'decimal', unit: 'м', ref: 'change' },
    { op: 'setEvent', collectionId: '$records', event: { dateFieldId: '$day' } },
    ...[
      [currentDay, '1200'], [currentDay, '34.50'], [currentDay, '-1234.50'], [currentDay, '0'],
      [previousDay, '-2.25'], [previousDay, '0.00'],
    ].map(([day, change]) => ({ op: 'createRecord', collectionId: '$records', values: { $day: day, $change: change } })),
  ], context())

  const summary = await periodSummary({ period: 'day', sectionId: refs.section }, calendar)
  const action = summary.sections[0]!.actions[0]!
  const change = { fieldId: refs.change, name: 'Изменение', unit: 'м' }
  expect(action.current.count).toBe(4)
  expect(action.current.sums).toHaveLength(2)
  expect(action.current.sums).toEqual(expect.arrayContaining([
    { ...change, sign: 'positive', amount: '1234.50' },
    { ...change, sign: 'negative', amount: '-1234.50' },
  ]))
  expect(action.previous).toEqual({ count: 2, sums: [{ ...change, sign: 'negative', amount: '-2.25' }] })

  const rows = periodReport(summary, calendar.timeZone).find(group => group.heading === 'Замеры')?.rows
  expect(rows).toHaveLength(3)
  expect(rows).toEqual(expect.arrayContaining([
    { label: 'Измерения', value: '4, было 2' },
    { label: 'Изменение (+)', value: '+1\u00a0234,5\u00a0м, было 0' },
    { label: 'Изменение (−)', value: '−1\u00a0234,5\u00a0м, было −2,25' },
  ]))

  const { totals } = await runQuery({ collectionId: refs.records, tableFilter: { from: currentDay, to: currentDay } }, calendar)
  expect(totals).toEqual({ count: 4, sums: [{ fieldId: refs.change, unit: 'м', amount: '0.00' }] })
})

it('сравнивает знаки отдельно для каждого столбца и валюты в обоих периодах', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Расчёты', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Операции', ref: 'records' },
    { op: 'addField', collectionId: '$records', name: 'День', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$records', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$records', name: 'Поправка', type: 'money', ref: 'adjustment' },
    { op: 'setEvent', collectionId: '$records', event: { dateFieldId: '$day' } },
    ...[
      { $day: currentDay, $amount: money('7.25', 'RUB'), $adjustment: money('-1', 'RUB') },
      { $day: currentDay, $amount: money('0', 'RUB') },
      { $day: currentDay, $amount: money('4', 'EUR') },
      { $day: currentDay, $amount: money('-2', 'USD') },
      { $day: previousDay, $amount: money('-3.50', 'RUB'), $adjustment: money('-2', 'RUB') },
      { $day: previousDay, $amount: money('0', 'RUB') },
      { $day: previousDay, $amount: money('8', 'EUR') },
      { $day: previousDay, $amount: money('-3', 'USD') },
    ].map(values => ({ op: 'createRecord', collectionId: '$records', values })),
  ], context())

  const summary = await periodSummary({ period: 'day', sectionId: refs.section }, calendar)
  const { current, previous } = summary.sections[0]!.actions[0]!
  const amount = { fieldId: refs.amount, name: 'Сумма' }
  const adjustment = { fieldId: refs.adjustment, name: 'Поправка', currency: 'RUB' }
  expect(current.sums).toHaveLength(4)
  expect(current.sums).toEqual(expect.arrayContaining([
    { ...amount, currency: 'RUB', sign: 'positive', amount: '7.25' },
    { ...amount, currency: 'EUR', amount: '4' },
    { ...amount, currency: 'USD', amount: '-2' },
    { ...adjustment, amount: '-1' },
  ]))
  expect(previous.sums).toHaveLength(4)
  expect(previous.sums).toEqual(expect.arrayContaining([
    { ...amount, currency: 'RUB', sign: 'negative', amount: '-3.50' },
    { ...amount, currency: 'EUR', amount: '8' },
    { ...amount, currency: 'USD', amount: '-3' },
    { ...adjustment, amount: '-2' },
  ]))

  const rows = periodReport(summary, calendar.timeZone).find(group => group.heading === 'Расчёты')?.rows
  expect(rows).toHaveLength(6)
  expect(rows).toEqual(expect.arrayContaining([
    { label: 'Операции', value: '4, было 4' },
    { label: 'Сумма (+)', value: '+7,25\u00a0₽, было 0' },
    { label: 'Сумма (−)', value: '0\u00a0₽, было −3,5' },
    { label: 'Сумма', value: '4\u00a0€, было 8' },
    { label: 'Сумма', value: '−2\u00a0$, было −3' },
    { label: 'Поправка', value: '−1\u00a0₽, было −2' },
  ]))
})
