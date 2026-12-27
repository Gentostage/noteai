import { beforeAll, expect, it } from 'vitest'
import { applyPlan, runQuery } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const calendar = { pool, timeZone: 'Europe/Moscow', now: new Date('2026-03-10T00:00:00Z') }
const rub = (amount: string) => ({ amount, currency: 'RUB' })
const literal = 'лампа %_\\'
const day = '2026-03-09'
let ids: Record<string, string>

beforeAll(async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Проверка отбора', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Объекты', ref: 'owners' },
    { op: 'addField', collectionId: '$owners', type: 'text', name: 'Название', ref: 'title' },
    { op: 'setTitleField', collectionId: '$owners', fieldId: '$title' },
    { op: 'createRecord', collectionId: '$owners', ref: 'a', values: { $title: `Объект ${literal}` } },
    { op: 'createRecord', collectionId: '$owners', ref: 'b', values: { $title: 'Другой объект' } },
    { op: 'createCollection', sectionId: '$section', name: 'События', ref: 'events' },
    { op: 'addField', collectionId: '$events', type: 'datetime', name: 'Время действия', ref: 'at' },
    { op: 'addField', collectionId: '$events', type: 'text', name: 'Описание', ref: 'note' },
    { op: 'addField', collectionId: '$events', type: 'choice', name: 'Вид', ref: 'kind' },
    { op: 'addOption', fieldId: '$kind', name: `Вид ${literal}`, ref: 'option' },
    { op: 'addOption', fieldId: '$kind', name: 'Контрольный замер', ref: 'markOption' },
    { op: 'addField', collectionId: '$events', type: 'boolean', name: 'Начальная отметка', ref: 'mark' },
    { op: 'addField', collectionId: '$events', type: 'link', targetCollectionId: '$owners', name: 'Откуда', ref: 'from' },
    { op: 'addField', collectionId: '$events', type: 'link', targetCollectionId: '$owners', name: 'Куда', ref: 'to' },
    { op: 'addField', collectionId: '$events', type: 'money', name: 'Общая сумма', ref: 'money' },
    { op: 'addField', collectionId: '$events', type: 'money', name: 'Первая часть', ref: 'firstPart' },
    { op: 'addField', collectionId: '$events', type: 'money', name: 'Вторая часть', ref: 'secondPart' },
    { op: 'setEvent', collectionId: '$events', event: {
      dateFieldId: '$at', valueFieldId: '$money', labelFieldId: '$note',
      transfer: { fromFieldId: '$from', toFieldId: '$to' },
      parts: { fieldIds: ['$firstPart', '$secondPart'] },
    } },
    { op: 'addComputedField', collectionId: '$owners', name: 'Остаток', computed: {
      aggregate: 'sum', sourceCollectionId: '$events', linkFieldId: '$from', fieldId: '$money',
      sinceLast: { dateFieldId: '$at', partitionFieldId: '$from', markerFieldId: '$mark', markerValue: true },
    } },
    { op: 'addComputedField', collectionId: '$owners', name: 'Сумма после замера', computed: {
      aggregate: 'sum', sourceCollectionId: '$events', linkFieldId: '$from', fieldId: '$money',
      sinceLast: { dateFieldId: '$at', partitionFieldId: '$from', markerFieldId: '$kind', markerValue: '$markOption' },
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'before', values: {
      $at: '2026-03-08T20:59:59.999999Z', $from: '$a', $money: rub('5'),
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'opening', values: {
      $at: '2026-03-08T21:00:00Z', $from: '$a', $mark: true, $money: rub('100'),
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'textMatch', values: {
      $at: '2026-03-08T21:00:01Z', $from: '$b', $money: rub('9007199254740993.123456789012345678'),
      $firstPart: rub('9007199254740993'), $secondPart: rub('0.123456789012345678'),
    } },
    { op: 'updateRecord', collectionId: '$events', recordId: '$textMatch', values: { $note: `Синяя ${literal.toUpperCase()}` } },
    { op: 'createRecord', collectionId: '$events', ref: 'choiceMatch', values: {
      $at: '2026-03-09T01:00:00Z', $from: '$b', $kind: '$option', $money: rub('0.876543210987654322'),
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'transfer', values: {
      $at: '2026-03-09T02:00:00Z', $from: '$a', $to: '$b', $money: rub('-5'),
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'measurement', values: {
      $at: '2026-03-09T03:00:00Z', $from: '$a', $kind: '$markOption', $money: rub('70'),
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'labelMatch', values: {
      $at: '2026-03-09T20:59:59.999999Z', $from: '$a', $money: { amount: '4.005', currency: 'USD' },
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'after', values: {
      $at: '2026-03-09T21:00:00Z', $from: '$a', $money: rub('500'),
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'undated', values: { $from: '$a', $money: rub('300') } },
    { op: 'createRecord', collectionId: '$events', ref: 'wildcard', values: {
      $at: '2026-03-09T04:00:00Z', $from: '$b', $note: 'Лампа А\\', $money: rub('50'),
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'noAmount', values: {
      $at: '2026-03-09T05:00:00Z', $from: '$a',
    } },
    { op: 'createRecord', collectionId: '$events', values: {
      $at: '2026-03-09T06:00:00Z', $from: '$a', $money: rub('1000'),
    } },
    { op: 'createCollection', sectionId: '$section', name: 'Дни', ref: 'days' },
    { op: 'addField', collectionId: '$days', type: 'date', name: 'День', ref: 'day' },
    { op: 'addField', collectionId: '$days', type: 'decimal', name: 'Температура', unit: '°C', aggregates: ['avg'], ref: 'reading' },
    { op: 'setEvent', collectionId: '$days', event: { dateFieldId: '$day', valueFieldId: '$reading' } },
    { op: 'createRecord', collectionId: '$days', ref: 'today', values: { $day: day, $reading: '19.4' } },
    { op: 'createRecord', collectionId: '$days', ref: 'tomorrow', values: { $day: '2026-03-10', $reading: '21' } },
    { op: 'createCollection', sectionId: '$section', name: 'Измерения', ref: 'ordinary' },
    { op: 'addField', collectionId: '$ordinary', type: 'date', name: 'Дата ввода', ref: 'recordDate' },
    { op: 'addField', collectionId: '$ordinary', type: 'text', name: 'Материал', ref: 'material' },
    { op: 'addField', collectionId: '$ordinary', type: 'decimal', name: 'Масса', unit: 'кг', ref: 'weight' },
    { op: 'addField', collectionId: '$ordinary', type: 'integer', name: 'Количество', unit: 'шт', ref: 'quantity' },
    { op: 'addField', collectionId: '$ordinary', type: 'decimal', aggregates: ['min'], name: 'Коэффициент', ref: 'rate' },
    { op: 'createRecord', collectionId: '$ordinary', values: {
      $material: 'Гранулы', $recordDate: day, $weight: '0.1', $quantity: 2, $rate: '200',
    } },
    { op: 'createRecord', collectionId: '$ordinary', values: {
      $material: 'Гранулы', $recordDate: '2026-03-11', $weight: '0.2', $quantity: 5, $rate: '300',
    } },
  ], { ...calendar, clientId: 'table-filter-fixture', source: 'Тестовый отбор строк и итогов' })
  ids = refs
})

it('добавляет литеральный поиск и местный период к фильтрам виджета перед сортировкой и пагинацией', async () => {
  const query = {
    collectionId: ids.events,
    recordIds: ['before', 'opening', 'textMatch', 'choiceMatch', 'transfer', 'measurement', 'labelMatch', 'after', 'undated', 'wildcard', 'noAmount']
      .map(key => ids[key]),
    filters: [{ field: { fieldId: ids.money }, op: 'isNotNull' }],
    select: [{ key: 'time', field: { fieldId: ids.at } }],
    orderBy: [{ key: 'time', direction: 'asc' }],
    tableFilter: { text: ` ${literal.toUpperCase()} `, from: day, to: day },
  }
  const result = await runQuery(query, calendar)
  expect(result.rows.map(row => row.id)).toEqual([
    ids.opening, ids.textMatch, ids.choiceMatch, ids.transfer, ids.measurement, ids.labelMatch,
  ])
  expect(result.totals).toEqual({ count: 6, sums: [
    { fieldId: ids.money, currency: 'RUB', amount: '9007199254740994.000000000000000000' },
    { fieldId: ids.money, currency: 'USD', amount: '4.005' },
  ] })
  const page = await runQuery({ ...query, offset: 1, limit: 1 }, calendar)
  expect(page.rows).toEqual([{ id: ids.textMatch, version: 2, time: '2026-03-08T21:00:01.000000Z' }])
  expect(page.totals).toEqual(result.totals)
  expect(await runQuery({ ...query, offset: 6 }, calendar)).toMatchObject({ rows: [], totals: result.totals })
})

it('включает обе границы по дате действия и не складывает величины с запрещённым sum', async () => {
  const query = { collectionId: ids.days }
  const from = await runQuery({ ...query, tableFilter: { from: day } }, calendar)
  expect(from.totals).toEqual({ count: 2, sums: [] })
  const to = await runQuery({ ...query, tableFilter: { to: day } }, calendar)
  expect(to.rows).toEqual([{ id: ids.today, version: 1 }])
  expect(to.totals).toEqual({ count: 1, sums: [] })
  await expect(runQuery({ ...query, tableFilter: { from: '2026-02-30' } }, calendar)).rejects.toMatchObject({ code: 'VALIDATION' })
})

it('суммирует разрешённые столбцы таблицы по отдельности и формирует итог только для активного отбора', async () => {
  const query = { collectionId: ids.ordinary }
  const period = { from: day, to: day }
  const noEventDate = await runQuery({ ...query, tableFilter: period }, calendar)
  expect(noEventDate.rows).toHaveLength(2)
  expect(noEventDate.totals).toBeUndefined()
  expect((await runQuery({ ...query, tableFilter: { text: ' ' } }, calendar)).totals).toBeUndefined()
  expect((await runQuery({ ...query, tableFilter: { text: 'гранулы', ...period } }, calendar)).totals).toEqual({
    count: 2,
    sums: [
      { fieldId: ids.weight, amount: '0.3', unit: 'кг' },
      { fieldId: ids.quantity, amount: '7', unit: 'шт' },
    ],
  })
  expect(await runQuery({ ...query, tableFilter: { text: 'Опилки' } }, calendar)).toMatchObject({ rows: [], totals: { count: 0, sums: [] } })
})

it('по отдельному параметру исключает отметки обоих сводов до взятия страницы', async () => {
  const read = {
    collectionId: ids.events,
    recordIds: [ids.opening, ids.measurement, ids.choiceMatch],
    select: [{ key: 'time', field: { fieldId: ids.at } }],
    orderBy: [{ key: 'time', direction: 'asc' }],
    limit: 1,
  }
  expect((await runQuery(read, calendar)).rows.map(row => row.id)).toEqual([ids.opening])
  const first = await runQuery({ ...read, excludeMarkers: true }, calendar)
  expect(first.rows.map(row => row.id)).toEqual([ids.choiceMatch])
  expect((await runQuery({ ...read, excludeMarkers: true, offset: 1 }, calendar)).rows).toEqual([])
})
