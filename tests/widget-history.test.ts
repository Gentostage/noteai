import { randomUUID } from 'node:crypto'
import { Client, type QueryConfig } from 'pg'
import { expect, it, vi } from 'vitest'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan, changeWidgets, listWidgets, readHome, readOverview, runQuery } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const now = new Date('2031-04-15T21:40:00Z') // 16 апреля, 00:40 по местному времени
const context = () => ({ pool, timeZone: 'Europe/Moscow', now, clientId: randomUUID(), source: 'Тест истории' })
const money = (amount: string, currency = 'EUR') => ({ amount, currency })
const overview = async (sectionId: string) => (await readOverview({ ...context(), sectionId })).items
const card = (sectionId: string, title: string, value: unknown) =>
  ({ op: 'create', sectionId, title, template: 'card', bindings: { value } })
const record = (collectionId: string, recordId: string, fieldId: string) =>
  ({ kind: 'record', collectionId, recordId, fieldId })
const total = (collectionId: string, fieldId: string, options = {}) => ({
  kind: 'query', key: 'total', query: { collectionId, aggregates: [{ key: 'total', op: 'sum', field: { fieldId } }], ...options },
})

it('месяц и последние дни фиксируют начало периода, заканчиваются сейчас и учитывают местную полночь', async () => {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Периоды', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Замеры', ref: 'events' },
    { op: 'addField', collectionId: '$events', name: 'Когда', type: 'datetime', ref: 'at' },
    { op: 'addField', collectionId: '$events', name: 'Объём', type: 'decimal', ref: 'n' },
    { op: 'setEvent', collectionId: '$events', event: { dateFieldId: '$at', valueFieldId: '$n' } },
    ...[
      ['2031-03-31T20:59:00Z', '800'], ['2031-03-31T21:00:00Z', '10.05'],
      ['2031-04-14T20:59:59Z', '2.1'], ['2031-04-14T21:00:00Z', '-1'],
      ['2031-04-15T21:30:00Z', '0.1'], ['2031-04-15T22:00:00Z', '500'],
    ].map(([$at, $n]) => ({ op: 'createRecord', collectionId: '$events', values: { $at, $n } })),
  ], context())
  const range = (value: object) => total(r.events!, r.n!, {
    filters: [{ field: { fieldId: r.at }, op: 'inDateRange', value }],
  })
  await changeWidgets([
    card(r.s!, 'Месяц', range({ kind: 'thisMonth' })),
    card(r.s!, 'Три дня', range({ kind: 'lastDays', days: 3 })),
    card(r.s!, 'Два дня', range({ kind: 'lastDays', days: 2 })),
    card(r.s!, 'Прогноз', total(r.events!, r.n!, { timeline: 'all' })),
  ], context())
  const before = await listWidgets({ ...context(), sectionId: r.s! })
  const [month, days, short, forecast] = await overview(r.s!)
  expect(month!.sparkline).toHaveLength(12)
  expect(month!.sparkline?.[0]).toEqual({ date: '2031-04-01', value: '10.05' })
  expect(month!.sparkline?.at(-1)).toEqual({ date: '2031-04-16', value: '11.25' })
  expect(month!.data.value!.rows[0]!.total).toBe(month!.sparkline!.at(-1)!.value)
  expect(days!.sparkline).toEqual([
    { date: '2031-04-14', value: '2.1' },
    { date: '2031-04-15', value: '1.1' },
    { date: '2031-04-16', value: '1.2' },
  ])
  expect(short!.sparkline).toBeUndefined()
  expect(forecast!.sparkline).toBeUndefined()
  expect(await listWidgets({ ...context(), sectionId: r.s! })).toEqual(before)
  const home = (await readHome(context())).sections.find(section => section.id === r.s)!
  expect(home.items.map(item => item.sparkline)).toEqual([month!.sparkline, days!.sparkline])
})

it('считает сразу всех владельцев за восемь недель, с отметкой, известной на конец каждой недели', async () => {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Недельные итоги', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Группы', ref: 'owners' },
    { op: 'addField', collectionId: '$owners', name: 'Ручное', type: 'money', ref: 'base' },
    { op: 'createRecord', collectionId: '$owners', values: { $base: money('2') }, ref: 'first' },
    { op: 'createRecord', collectionId: '$owners', values: {}, ref: 'second' },
    { op: 'createCollection', sectionId: '$s', name: 'Изменения', ref: 'events' },
    { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$events', name: 'Объект', type: 'link', targetCollectionId: '$owners', ref: 'owner' },
    { op: 'addField', collectionId: '$events', name: 'Отметка', type: 'boolean', ref: 'mark' },
    { op: 'addField', collectionId: '$events', name: 'Значение', type: 'money', ref: 'n' },
    { op: 'setEvent', collectionId: '$events', event: { dateFieldId: '$date', valueFieldId: '$n' } },
    { op: 'addComputedField', collectionId: '$owners', name: 'Итог', ref: 'total', computed: {
      sourceCollectionId: '$events', aggregate: 'sum', fieldId: '$n', linkFieldId: '$owner', timeline: 'current',
      sinceLast: { dateFieldId: '$date', partitionFieldId: '$owner', markerFieldId: '$mark', markerValue: true },
    } },
    ...['$first', '$second'].flatMap(($owner, i) => [
      ['2031-02-26', i ? '6' : '3', true], ['2031-03-10', '3', false], ['2031-04-04', '45', true],
      ['2031-04-16', '2.03', false], ['2031-04-20', '100', true],
    ].map(([$date, n, $mark]) => ({
      op: 'createRecord', collectionId: '$events', values: { $date, $owner, $mark, $n: money(String(n)) },
    }))),
  ], context())
  const ownerCard = (id: string, fieldId: string) => record(r.owners!, id, fieldId)
  await changeWidgets([
    card(r.s!, 'Первый', ownerCard(r.first!, r.total!)),
    card(r.s!, 'Второй', ownerCard(r.second!, r.total!)),
    card(r.s!, 'Вручную', ownerCard(r.first!, r.base!)),
  ], context())
  const query = vi.spyOn(Client.prototype, 'query')
  try {
    const [a, b, manual] = await overview(r.s!)
    expect(a!.data.value!.rows[0]!.value).toEqual(money('47.03'))
    expect(a!.sparkline?.map(p => p.date)).toEqual([
      '2031-03-02', '2031-03-09', '2031-03-16', '2031-03-23', '2031-03-30', '2031-04-06', '2031-04-13', '2031-04-16',
    ])
    expect(a!.sparkline?.map(p => p.value)).toEqual(['3', '3', '6', '6', '6', '45', '45', '47.03'])
    expect(b!.sparkline?.map(p => p.value)).toEqual(['6', '6', '9', '9', '9', '45', '45', '47.03'])
    expect(manual!.sparkline).toBeUndefined()
    const requests = query.mock.calls.map(([statement]: [string | QueryConfig, ...unknown[]]) =>
      typeof statement === 'string' ? statement : statement.text)
    // Один свод для текущих значений и один на все точки обеих карточек.
    expect(requests.filter(s => s.includes(r.events!.replaceAll('-', '')) && s.includes('source_rows'))).toHaveLength(2)
  }
  finally { query.mockRestore() }

  const { refs } = await applyPlan([
    { op: 'setFormula', collectionId: r.owners, name: 'Дважды', ref: 'double',
      formula: { op: 'multiply', left: { op: 'field', fieldId: r.total }, right: { op: 'value', value: 2 } } },
  ], context())
  await changeWidgets([card(r.s!, 'Расчёт', ownerCard(r.first!, refs.double!))], context())
  expect((await overview(r.s!)).at(-1)?.sparkline?.map(p => p.value)).toEqual(['6', '6', '12', '12', '12', '90', '90', '94.06'])
  await applyPlan([{
    op: 'createRecord', collectionId: r.events, values: {
      [r.owner!]: r.first, [r.date!]: '2031-03-01', [r.n!]: money('8', 'USD'),
    },
  }], context())
  const [mixed, single] = await overview(r.s!)
  expect(mixed!.data.value!.rows[0]!.value).toEqual([money('47.03'), money('8', 'USD')])
  expect(mixed!.sparkline).toBeUndefined()
  expect(single!.sparkline).toHaveLength(8)
})

async function markedGroups(name: string, orderWithinDate = false) {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name, ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Стенды', ref: 'owners' },
    ...['a', 'b', 'c', 'd'].map(ref => ({ op: 'createRecord', collectionId: '$owners', ref, values: {} })),
    { op: 'createCollection', sectionId: '$s', name: 'Замеры', ref: 'events' },
    { op: 'addField', collectionId: '$events', name: 'Стенд', type: 'link', targetCollectionId: '$owners', ref: 'owner' },
    { op: 'addField', collectionId: '$events', name: 'Группа стендов', type: 'link', targetCollectionId: '$owners', ref: 'region' },
    { op: 'addField', collectionId: '$events', name: 'Момент', type: 'datetime', ref: 'at' },
    { op: 'addField', collectionId: '$events', name: 'Отметка', type: 'boolean', ref: 'mark' },
    { op: 'addField', collectionId: '$events', name: 'Уровень', type: 'decimal', ref: 'n' },
    { op: 'addField', collectionId: '$events', name: 'Контроль', type: 'decimal', ref: 'extra' },
    { op: 'setEvent', collectionId: '$events', event: { dateFieldId: '$at', valueFieldId: '$n' } },
    ...([
      ['a', '10T03:00', '3'], ['a', '11T08:30', '-1'],
      // Первая отметка приходится уже на 12-е по местному времени, следующая не стирает эту точку.
      ['a', '11T21:05', '20', true], ['a', '13T07:20', '24', true], ['a', '14T10:00', '-2'], ['a', '15T21:05', '5'],
      // У второго стенда есть только будущая отметка (сегодня после момента чтения).
      ['b', '10T10:00', '7'], ['b', '11T08:00', '4'], ['b', '14T09:00', '2'], ['b', '15T21:45', '56', true],
      // До отметки по третьему стенду нет ни одной строки.
      ['c', '14T05:30', '6', true], ['c', '15T21:20', '2'],
      ['d', '10T09:00', '8'], ['d', '15T12:15', '17', true], ['d', '15T21:30', '1'],
    ] as const).map(([owner, stamp, $n, $mark = false]) => ({
      op: 'createRecord', collectionId: '$events',
      values: {
        $owner: '$' + owner, $region: owner === 'd' ? '$d' : '$a', $at: '2031-04-' + stamp + ':00Z',
        $n, $mark, $extra: owner === 'a' ? $n : null,
      },
    })),
  ], context())
  const sinceLast = { dateFieldId: r.at, partitionFieldId: r.owner, markerFieldId: r.mark, markerValue: true, orderWithinDate }
  const week = { field: { fieldId: r.at }, op: 'inDateRange', value: { kind: 'lastDays', days: 7 } }
  return { r, sinceLast, week }
}

it.each([false, true])('отсекает неизвестное начало каждого свода и зависимой формулы, orderWithinDate=%s', async (ordered) => {
  const { r, sinceLast, week } = await markedGroups(ordered ? 'С порядком' : 'По дате', ordered)
  const { refs: f } = await applyPlan([
    ...['owner', 'region'].map(ref => ({
      op: 'addComputedField', collectionId: r.owners, name: ref === 'owner' ? 'Показатель' : 'Общий итог', ref,
      computed: {
        sourceCollectionId: r.events, linkFieldId: r[ref], fieldId: r.n, aggregate: 'sum',
        timeline: 'current', filters: [week], sinceLast,
      },
    })),
    { op: 'setFormula', collectionId: r.owners, name: 'Расчёт', ref: 'formula', formula: {
      op: 'firstOf', items: [{ op: 'field', fieldId: '$owner' }, { op: 'value', value: '81' }],
    } },
  ], context())
  const make = (name: string, id: string, fieldId = f.owner!) => card(r.s!, name, record(r.owners!, id, fieldId))
  await changeWidgets([
    make('Две отметки', r.a!), make('Без отметок на сегодня', r.b!), make('Две точки', r.d!),
    make('С запасным значением', r.c!, f.formula), make('Вместе', r.a!, f.region),
  ], context())
  const [a, b, d, formula, combined] = await overview(r.s!)
  expect.soft(a!.sparkline?.map(p => [p.date, p.value])).toEqual([
    ['2031-04-12', '20'], ['2031-04-13', '24'], ['2031-04-14', '22'], ['2031-04-15', '22'], ['2031-04-16', '27'],
  ])
  expect(b!.sparkline?.map(p => p.value)).toEqual(['7', '11', '11', '11', '13', '13', '13'])
  expect(d!.data.value!.rows[0]!.value).toBe('18')
  expect.soft(d!.sparkline).toBeUndefined()
  expect.soft(formula!.sparkline?.map(p => p.value)).toEqual(['6', '6', '8'])
  expect.soft(combined!.sparkline?.map(p => p.value)).toEqual(['41', '41', '48'])
  expect(combined!.data.value!.rows[0]!.value).toBe('48')
})

it('обычная сумма берёт самую позднюю первую отметку только у вошедших в неё групп', async () => {
  const { r, sinceLast, week } = await markedGroups('Все стенды')
  const source = total(r.events!, r.n!, { sinceLast, filters: [week, { field: { fieldId: r.region }, op: 'eq', value: r.a }] })
  const query = {
    ...source.query,
    aggregates: [...source.query.aggregates, { key: 'extra', op: 'sum', field: { fieldId: r.extra } }],
    ratios: [{ key: 'share', numerator: 'extra', denominator: 'total' }],
  }
  await changeWidgets([
    card(r.s!, 'Три стенда', source),
    card(r.s!, 'Контрольный столбец', { kind: 'query', query, key: 'extra' }),
    card(r.s!, 'Доля', { kind: 'query', query, key: 'share' }),
  ], context())
  const [summary, extra, share] = await overview(r.s!)
  expect(summary!.data.value!.rows).toEqual([{ total: '48' }])
  // Отдельный запрос на прежнюю дату по-прежнему суммирует доступные тогда строки.
  expect((await runQuery(source.query, { ...context(), now: new Date('2031-04-11T12:00Z') })).rows).toEqual([{ total: '13' }])
  expect.soft(summary!.sparkline).toEqual([
    { date: '2031-04-14', value: '41' }, { date: '2031-04-15', value: '41' }, { date: '2031-04-16', value: '48' },
  ])
  expect.soft(extra!.sparkline?.map(p => p.value)).toEqual(['20', '24', '22', '22', '27'])
  expect(share!.sparkline?.map(p => p.date)).toEqual(['2031-04-14', '2031-04-15', '2031-04-16'])
})

it('срок известности у каждой валюты свой, включая валюту совсем без отметок', async () => {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Единицы', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Объекты', ref: 'objects' },
    { op: 'createRecord', collectionId: '$objects', values: {}, ref: 'one' },
    { op: 'createCollection', sectionId: '$s', name: 'Изменения', ref: 'events' },
    { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$events', name: 'Объект', type: 'link', targetCollectionId: '$objects', ref: 'owner' },
    { op: 'addField', collectionId: '$events', name: 'Фиксация', type: 'boolean', ref: 'mark' },
    { op: 'addField', collectionId: '$events', name: 'Величина', type: 'money', ref: 'n' },
    { op: 'setEvent', collectionId: '$events', event: { dateFieldId: '$day', valueFieldId: '$n' } },
    ...(['EUR', 'USD'] as const).flatMap(currency => ['10', '13', '15'].map(day => ({
      op: 'createRecord', collectionId: '$events',
      values: { $day: '2031-04-' + day, $owner: '$one', $n: money('2', currency), $mark: currency === 'EUR' && day === '13' },
    }))),
  ], context())
  await changeWidgets(['EUR', 'USD'].map(currency => card(r.s!, currency, total(r.events!, r.n!, {
    sinceLast: { dateFieldId: r.day, partitionFieldId: r.owner, markerFieldId: r.mark, markerValue: true },
    filters: [
      { field: { fieldId: r.day }, op: 'inDateRange', value: { kind: 'lastDays', days: 7 } },
      { field: { fieldId: r.n }, op: 'gte', value: money('1', currency) },
    ],
  }))), context())
  const [marked, unmarked] = await overview(r.s!)
  expect(unmarked!.sparkline?.map(p => p.value)).toEqual(['2', '2', '2', '4', '4', '6', '6'])
  expect(marked!.sparkline?.map(p => p.value)).toEqual(['2', '2', '4', '4'])
})

it('не продолжает ручную отметку в прошлое, после сверки берёт только известный отрезок', async () => {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Отметки', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Участки', ref: 'owners' },
    { op: 'addField', collectionId: '$owners', name: 'Объём', type: 'decimal', ref: 'total' },
    { op: 'createRecord', collectionId: '$owners', values: { $total: '10' }, ref: 'id' },
    { op: 'createCollection', sectionId: '$s', name: 'Изменения', ref: 'events' },
    { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$events', name: 'Участок', type: 'link', targetCollectionId: '$owners', ref: 'owner' },
    { op: 'addField', collectionId: '$events', name: 'Изменение', type: 'decimal', ref: 'n' },
    { op: 'trackValue', fieldId: '$total', sourceCollectionId: '$events', linkFieldId: '$owner',
      dateFieldId: '$date', valueFieldId: '$n', operation: 'add' },
  ], context())
  const mark = (at: string) => ({ op: 'markValue', fieldId: r.total, recordId: r.id, value: '5.1', at })
  await applyPlan([mark('2031-03-26T14:30:00Z')], context())
  await applyPlan([
    ...['2031-03-18', '2031-04-04', '2031-04-12', '2031-04-20'].map($date => ({
      op: 'createRecord', collectionId: r.events, values: { [r.owner!]: r.id, [r.date!]: $date, [r.n!]: '1.1' },
    })),
  ], context())
  await changeWidgets([card(r.s!, 'Объём', record(r.owners!, r.id!, r.total!))], context())
  expect((await overview(r.s!))[0]!.sparkline).toEqual([
    { date: '2031-03-30', value: '5.1' }, { date: '2031-04-06', value: '6.2' },
    { date: '2031-04-13', value: '7.3' }, { date: '2031-04-16', value: '7.3' },
  ])
  await applyPlan([mark('2031-04-15T10:00:00Z')], context())
  const [reset] = await overview(r.s!)
  expect(reset!.data.value!.rows[0]!.value).toBe('5.1')
  expect(reset!.sparkline).toBeUndefined()
})

it('не придумывает динамику без даты или при неизменном числе', async () => {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Без истории', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Величины', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Значение', type: 'integer', ref: 'n' },
    { op: 'createRecord', collectionId: '$c', values: { $n: 7 }, ref: 'first' },
    { op: 'createRecord', collectionId: '$c', values: { $n: 4 }, ref: 'second' },
  ], context())
  const source = total(r.c!, r.n!)
  await changeWidgets([card(r.s!, 'Сумма', source)], context())
  expect((await overview(r.s!))[0]!.sparkline).toBeUndefined()

  await applyPlan([
    { op: 'addField', collectionId: r.c, name: 'Когда', type: 'date', ref: 'day' },
    { op: 'updateRecord', collectionId: r.c, recordId: r.first, values: { $day: '2031-01-03' } },
    { op: 'updateRecord', collectionId: r.c, recordId: r.second, values: { $day: '2031-01-07' } },
  ], context())
  const [flat] = await overview(r.s!)
  expect(flat!.data.value!.rows[0]!.total).toBe('11')
  expect(flat!.sparkline).toBeUndefined()
})

it('не даёт чату использовать историю показателя другого раздела', async () => {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Первый раздел', ref: 'own' },
    { op: 'createSection', name: 'Другой раздел', ref: 'other' },
    { op: 'createCollection', sectionId: '$other', name: 'Измерения', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Значение', type: 'integer', ref: 'n' },
    { op: 'addField', collectionId: '$c', name: 'День', type: 'date', ref: 'date' },
    ...[1, 8, 15].map(day => ({
      op: 'createRecord', collectionId: '$c', values: { $n: day, $date: '2031-03-' + String(day).padStart(2, '0') },
    })),
  ], context())
  const [chat] = await db(pool).insert(chats).values({ sectionId: r.own, title: 'Проверка изоляции' }).returning()
  const scope = { chatId: chat!.id, sectionId: r.own! }
  const value = total(r.c!, r.n!)
  await changeWidgets([card(r.other!, 'Свод', value)], context())
  expect((await overview(r.other!))[0]!.sparkline).toHaveLength(8)
  const denied = { code: 'SCOPE_VIOLATION' }
  await expect(readOverview({ ...context(), scope, sectionId: r.other })).rejects.toMatchObject(denied)
  await expect(changeWidgets([card(r.own!, 'Чужой свод', value)], { ...context(), scope })).rejects.toMatchObject(denied)
})

it('учитывает обе стороны перемещения, порядок отметок в один день и пропускает серию с делением на ноль', async () => {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Площадки', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Группы', ref: 'owners' },
    { op: 'createRecord', collectionId: '$owners', ref: 'a', values: {} },
    { op: 'createRecord', collectionId: '$owners', ref: 'b', values: {} },
    { op: 'createCollection', sectionId: '$s', name: 'Изменения', ref: 'events' },
    { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$events', name: 'Из', type: 'link', targetCollectionId: '$owners', ref: 'from' },
    { op: 'addField', collectionId: '$events', name: 'В', type: 'link', targetCollectionId: '$owners', ref: 'to' },
    { op: 'addField', collectionId: '$events', name: 'Граница', type: 'boolean', ref: 'mark' },
    { op: 'addField', collectionId: '$events', name: 'Величина', type: 'decimal', ref: 'n' },
    { op: 'setEvent', collectionId: '$events', event: { dateFieldId: '$day', valueFieldId: '$n',
      transfer: { fromFieldId: '$from', toFieldId: '$to' } } },
    { op: 'addComputedField', collectionId: '$owners', name: 'Сумма', ref: 'sum', computed: {
      sourceCollectionId: '$events', linkFieldId: '$from', fieldId: '$n', aggregate: 'sum', timeline: 'current', movements: true,
      sinceLast: { dateFieldId: '$day', partitionFieldId: '$from', markerFieldId: '$mark', markerValue: true, orderWithinDate: true },
    } },
    { op: 'setFormula', collectionId: '$owners', name: 'Доля', ref: 'rate',
      formula: { op: 'divide', left: { op: 'value', value: '12' }, right: { op: 'field', fieldId: '$sum' } } },
    { op: 'createRecord', collectionId: '$events', values: { $from: '$a', $day: '2031-02-14', $n: '8' } },
    { op: 'createRecord', collectionId: '$events', values: { $from: '$b', $day: '2031-02-14', $n: '0' } },
    { op: 'createRecord', collectionId: '$events', values: { $from: '$a', $to: '$b', $day: '2031-03-10', $n: '-3' } },
    { op: 'createRecord', collectionId: '$events', values: { $from: '$a', $day: '2031-04-04', $n: '15' } },
    { op: 'createRecord', collectionId: '$events', values: { $from: '$b', $day: '2031-04-04', $n: '1' } },
    { op: 'createRecord', collectionId: '$events', values: { $from: '$a', $to: '$b', $day: '2031-04-10', $n: '-2' } },
  ], context())
  await applyPlan([{
    op: 'createRecord', collectionId: r.events, values: { [r.from!]: r.a, [r.day!]: '2031-04-04', [r.n!]: '9', [r.mark!]: true },
  }], context())
  await changeWidgets([
    card(r.s!, 'Откуда', record(r.owners!, r.a!, r.sum!)),
    card(r.s!, 'Куда', { kind: 'query', query: {
      collectionId: r.owners, recordIds: [r.b], select: [{ key: 'sum', field: { fieldId: r.sum } }],
    } }),
    card(r.s!, 'Доля второй группы', record(r.owners!, r.b!, r.rate!)),
  ], context())
  const [a, b, ratio] = await overview(r.s!)
  expect(a!.sparkline?.map(p => p.value)).toEqual(['9', '7', '7'])
  expect(b!.sparkline?.map(p => p.value)).toEqual(['0', '0', '3', '3', '3', '4', '6', '6'])
  expect(Number(ratio!.data.value!.rows[0]!.value)).toBe(2)
  expect(ratio!.sparkline).toBeUndefined()
})
