import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { applyPlan, describeCatalog, runQuery, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const now = new Date('2030-04-04T12:00:00Z')
const calendar = { pool, timeZone: 'Europe/Moscow', now }
const context = () => ({ ...calendar, clientId: randomUUID(), source: 'Тест сводов исполнения' })
const money = (amount: string, currency: string) => ({ amount, currency })
const rub = (amount: string) => money(amount, 'RUB')
const usd = (amount: string) => money(amount, 'USD')

it('показывает выполненное, резерв, прогноз и остаток отдельно для каждой строки и валюты', async () => {
  const rollup = (ref: string, timeline: 'current' | 'future' | 'all', withZero = true) => ({
    op: 'addComputedField', collectionId: '$goals', name: ref, ref,
    computed: {
      sourceCollectionId: '$events', linkFieldId: '$goalLink', aggregate: 'sum', fieldId: '$amount', timeline,
      ...(withZero ? { magnitude: true, zeroFieldId: '$limit' } : {}),
    },
  })
  const goal = (ref: string, limit: ReturnType<typeof money> | null) => ({
    op: 'createRecord', collectionId: '$goals', ref, values: { $limit: limit },
  })
  const event = (goalId: string, day: string, amount: ReturnType<typeof money> | null, ref?: string) => ({
    op: 'createRecord', collectionId: '$events', ref, values: { $goalLink: goalId, $day: day, $amount: amount },
  })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Исполнение', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Нормы', ref: 'goals' },
    { op: 'createCollection', sectionId: '$section', name: 'События', ref: 'events' },
    { op: 'createCollection', sectionId: '$section', name: 'Подборка', ref: 'views' },
    { op: 'addField', collectionId: '$goals', type: 'money', name: 'Норма', ref: 'limit' },
    { op: 'addField', collectionId: '$events', type: 'money', name: 'Величина', ref: 'amount' },
    { op: 'addField', collectionId: '$events', type: 'date', name: 'Дата события', ref: 'day' },
    { op: 'addField', collectionId: '$events', type: 'link', targetCollectionId: '$goals', name: 'Норма', ref: 'goalLink' },
    { op: 'addField', collectionId: '$views', type: 'link', targetCollectionId: '$goals', name: 'Связанная норма', ref: 'viewLink' },
    { op: 'setEvent', collectionId: '$events', event: { dateFieldId: '$day', valueFieldId: '$amount' } },
    goal('first', rub('100')), goal('second', usd('50')), goal('noEvents', rub('25')),
    goal('noGoal', null), goal('noAmount', usd('12')),
    { op: 'createRecord', collectionId: '$views', ref: 'view', values: { $viewLink: '$second' } },
    { op: 'createRecord', collectionId: '$views', ref: 'withoutLink', values: {} },
    event('$first', '2030-04-03', rub('-40')),
    event('$first', '2030-04-04', rub('5.000000000000000001')),
    event('$first', '2030-04-05', rub('-20')),
    event('$second', '2030-04-05', usd('-10'), 'future'),
    event('$noAmount', '2030-04-04', null),
    rollup('done', 'current'), rollup('reserve', 'future'), rollup('forecast', 'all'), rollup('legacy', 'current', false),
    {
      op: 'setFormula', collectionId: '$goals', name: 'Остаток', ref: 'remaining',
      formula: { op: 'subtract', left: { op: 'field', fieldId: '$limit' }, right: { op: 'field', fieldId: '$done' } },
    },
  ], context())
  const read = () => runQuery({
    collectionId: refs.goals,
    select: ['done', 'reserve', 'forecast', 'legacy', 'remaining'].map(key => ({ key, field: { fieldId: refs[key] } })),
  }, calendar)
  const before = (await read()).rows
  expect(before).toEqual(expect.arrayContaining([
    {
      id: refs.first, version: 1, done: rub('45.000000000000000001'), reserve: rub('20'), forecast: rub('65.000000000000000001'),
      legacy: rub('-34.999999999999999999'), remaining: rub('54.999999999999999999'),
    },
    { id: refs.second, version: 1, done: usd('0'), reserve: usd('10'), forecast: usd('10'), legacy: null, remaining: usd('50') },
    { id: refs.noEvents, version: 1, done: rub('0'), reserve: rub('0'), forecast: rub('0'), legacy: null, remaining: rub('25') },
    { id: refs.noGoal, version: 1, done: null, reserve: null, forecast: null, legacy: null, remaining: null },
    { id: refs.noAmount, version: 1, done: null, reserve: usd('0'), forecast: null, legacy: null, remaining: null },
  ]))

  const related = await runQuery({
    collectionId: refs.views,
    select: ['remaining', 'done', 'again'].map(key => ({
      key, field: { via: refs.viewLink, fieldId: refs[key === 'again' ? 'done' : key] },
    })),
  }, calendar)
  expect(related.columns.map(column => column.key)).toEqual(['remaining', 'done', 'again'])
  expect(related.rows).toEqual(expect.arrayContaining([
    { id: refs.view, version: 1, done: usd('0'), again: usd('0'), remaining: usd('50') },
    { id: refs.withoutLink, version: 1, done: null, again: null, remaining: null },
  ]))

  const confirmation = await applyPlan([{
    op: 'updateRecord', collectionId: refs.events, recordId: refs.future, expectedVersion: 1,
    values: { [refs.day!]: '2030-04-04', [refs.amount!]: usd('-15') },
  }], context())
  expect((await read()).rows.find(row => row.id === refs.second)).toMatchObject({
    done: usd('15'), reserve: usd('0'), forecast: usd('15'), legacy: usd('-15'), remaining: usd('35'),
  })
  const confirmed = await runQuery({ collectionId: refs.events, recordIds: [refs.future] }, calendar)
  expect(confirmed.rows).toEqual([{ id: refs.future, version: 2 }])
  await undoGroup(confirmation.groupId, context())
  expect((await read()).rows).toEqual(before)
})

it('суммирует модули предельных целых и защищает поле для нуля от несовместимых изменений', async () => {
  const base = { sourceCollectionId: '$events', linkFieldId: '$owner', aggregate: 'sum', fieldId: '$amount' }
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Совместимость формул', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Цели', ref: 'goals' },
    { op: 'createCollection', sectionId: '$section', name: 'События', ref: 'events' },
    { op: 'addField', collectionId: '$goals', type: 'integer', unit: 'ед.', name: 'Норма', ref: 'limit' },
    { op: 'addField', collectionId: '$goals', type: 'decimal', unit: 'м', name: 'Длина', ref: 'length' },
    { op: 'addField', collectionId: '$goals', type: 'money', unit: 'ед.', name: 'Сумма', ref: 'money' },
    { op: 'addField', collectionId: '$events', type: 'integer', unit: 'ед.', name: 'Величина', ref: 'amount' },
    { op: 'addField', collectionId: '$events', type: 'integer', unit: 'ед.', name: 'Изменение', ref: 'change' },
    { op: 'addField', collectionId: '$events', type: 'date', name: 'Дата', ref: 'day' },
    { op: 'addField', collectionId: '$events', type: 'boolean', name: 'Отметка', ref: 'marker' },
    { op: 'addField', collectionId: '$events', type: 'link', targetCollectionId: '$goals', name: 'Норма', ref: 'owner' },
    { op: 'createRecord', collectionId: '$goals', ref: 'first', values: { $limit: 5 } },
    { op: 'createRecord', collectionId: '$goals', ref: 'empty', values: { $limit: 2 } },
    { op: 'createRecord', collectionId: '$events', values: { $owner: '$first', $amount: -2147483648 } },
    { op: 'createRecord', collectionId: '$events', values: { $owner: '$first', $amount: 2 } },
    {
      op: 'addComputedField', collectionId: '$goals', name: 'Модуль', ref: 'total',
      computed: { ...base, magnitude: true, zeroFieldId: '$limit' },
    },
  ], context())
  const { columns, rows } = await runQuery({
    collectionId: refs.goals, select: [{ key: 'total', field: { fieldId: refs.total } }],
  }, calendar)
  expect(columns).toEqual([{ key: 'total', type: 'decimal', unit: 'ед.' }])
  expect(rows).toEqual(expect.arrayContaining([
    { id: refs.first, version: 1, total: '2147483650' }, { id: refs.empty, version: 1, total: '0' },
  ]))

  const newRollup = { ...base, sourceCollectionId: refs.events, linkFieldId: refs.owner, fieldId: refs.amount }
  for (const zeroFieldId of [refs.amount, refs.length, refs.money, refs.total]) {
    await expect(applyPlan([{
      op: 'addComputedField', collectionId: refs.goals, name: 'Неподходящее поле', computed: { ...newRollup, zeroFieldId },
    }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  }
  for (const computed of [
    { ...newRollup, aggregate: 'count', zeroFieldId: refs.limit },
    { ...newRollup, aggregate: 'avg', magnitude: true },
    { ...newRollup, movements: true, magnitude: true },
  ]) {
    await expect(applyPlan([{
      op: 'addComputedField', collectionId: refs.goals, name: 'Несовместимый агрегат', computed,
    }], context())).rejects.toMatchObject({ code: 'INVALID_AGGREGATE' })
  }
  await expect(applyPlan([{ op: 'archiveField', fieldId: refs.limit }], context()))
    .rejects.toMatchObject({ code: 'DEPENDENCY', details: { id: refs.limit, fieldId: refs.total } })

  const before = await describeCatalog({ pool })
  const sinceLast = { dateFieldId: refs.day, partitionFieldId: refs.owner, markerFieldId: refs.marker, markerValue: true, orderWithinDate: true }
  await expect(applyPlan([
    { op: 'addComputedField', collectionId: refs.goals, name: 'Отметки', ref: 'marked', computed: { ...newRollup, sinceLast } },
    { op: 'addComputedField', collectionId: refs.goals, name: 'Изменения', ref: 'updates', computed: { ...newRollup, sinceLast, fieldId: refs.change } },
    { op: 'setFormula', fieldId: refs.limit, seedMarkers: true,
      formula: { op: 'add', left: { op: 'field', fieldId: '$marked' }, right: { op: 'field', fieldId: '$updates' } } },
  ], context())).rejects.toMatchObject({ code: 'DEPENDENCY', details: { id: refs.limit, fieldId: refs.total, op: 'setFormula' } })
  expect(await describeCatalog({ pool })).toEqual(before)
})
