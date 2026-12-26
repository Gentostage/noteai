import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import { withTransaction } from '../server/db'
import { applyPlan, removeChart, runQuery, saveChart, undoGroup } from '../server/engine'
import { table } from '../server/engine/names'
import { withTemporaryDatabase } from './temp-db'

const context = (pool: Pool) => ({ pool, clientId: randomUUID(), source: 'Тест среза по отметке' })

it('определяет границы отдельно для каждого ключа до фильтров и сохраняет обычный исторический итог', async () => {
  await withTemporaryDatabase(async (pool) => {
    const record = (ref: string, key: string | null, date: string | null, value: number, anchor = false) => ({
      op: 'createRecord', collectionId: '$events', ref,
      values: { $key: key, $date: date, $amount: value, $anchor: anchor },
    })
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Периоды', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Направления', ref: 'keys' },
      { op: 'createCollection', sectionId: '$section', name: 'Наблюдения', ref: 'events' },
      { op: 'addField', collectionId: '$keys', name: 'Название', type: 'text', ref: 'name' },
      { op: 'setTitleField', collectionId: '$keys', fieldId: '$name' },
      { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'date' },
      { op: 'addField', collectionId: '$events', name: 'Метка', type: 'boolean', ref: 'anchor' },
      { op: 'addField', collectionId: '$events', name: 'Значение', type: 'integer', ref: 'amount' },
      { op: 'addField', collectionId: '$events', name: 'Направление', type: 'link', targetCollectionId: '$keys', ref: 'key' },
      { op: 'createRecord', collectionId: '$keys', ref: 'a', values: { $name: 'A' } },
      { op: 'createRecord', collectionId: '$keys', ref: 'b', values: { $name: 'B' } },
      { op: 'createRecord', collectionId: '$keys', ref: 'c', values: { $name: 'C' } },
      record('oldA', '$a', '2026-02-10', 10),
      record('oldMarker', '$a', '2026-02-20', 50, true),
      record('early', '$a', '2026-03-01', 4),
      record('currentMarker', '$a', '2026-03-05', 100, true),
      record('sameDay', '$a', '2026-03-05', 7),
      record('next', '$a', '2026-03-10', 30),
      record('deletedMarker', '$a', '2026-03-15', 999, true),
      record('noDate', '$a', null, 102),
      record('oldB', '$b', '2026-02-15', 20),
      record('secondMarker', '$b', '2026-03-02', 200, true),
      record('secondNext', '$b', '2026-03-03', 11),
      record('oldC', '$c', '2026-02-26', 12),
      record('undatedC', '$c', null, 13),
      record('withoutKey', null, '2026-03-01', 21),
      record('markerWithoutKey', null, '2026-03-21', 111, true),
      { op: 'deleteRecord', collectionId: '$events', recordId: '$deletedMarker' },
    ], context(pool))

    const aggregate = { collectionId: refs.events, aggregates: [{ key: 'total', op: 'sum', field: { fieldId: refs.amount } }] }
    const sinceLast = { dateFieldId: refs.date, partitionFieldId: refs.key, markerFieldId: refs.anchor, markerValue: true }
    const grouped = { ...aggregate, groupBy: [{ key: 'group', field: { fieldId: refs.key } }], sinceLast }
    const target = { pool, timeZone: 'Europe/Moscow', now: new Date('2026-03-12T10:00:00Z') }
    const label = (id: string | undefined, text: string) => ({ id, label: text })

    expect((await runQuery(grouped, target)).rows).toEqual([
      { group: label(refs.a, 'A'), total: '137' },
      { group: label(refs.b, 'B'), total: '211' },
      { group: label(refs.c, 'C'), total: '25' },
      { group: null, total: '132' },
    ])
    const normal = { field: { fieldId: refs.anchor }, op: 'eq', value: false }
    expect((await runQuery({ ...grouped, filters: [normal] }, target)).rows).toEqual([
      { group: label(refs.a, 'A'), total: '37' },
      { group: label(refs.b, 'B'), total: '11' },
      { group: label(refs.c, 'C'), total: '25' },
      { group: null, total: '21' },
    ])
    await expect(runQuery({ ...grouped, sinceLast: { ...sinceLast, dateFieldId: refs.name } }, target))
      .rejects.toMatchObject({ code: 'NOT_FOUND' })
    const historical = {
      ...aggregate, filters: [{ field: { fieldId: refs.date }, op: 'inDateRange', value: { kind: 'lastMonth' } }],
    }
    expect((await runQuery(historical, target)).rows).toEqual([{ total: '92' }])
    expect((await runQuery({ ...historical, sinceLast }, target)).rows).toEqual([{ total: '12' }])

    const { refs: money } = await applyPlan([
      { op: 'addField', collectionId: refs.events, name: 'Сумма', type: 'money', ref: 'cash' },
      {
        op: 'createRecord', collectionId: refs.events,
        values: { [refs.key!]: refs.a, [refs.date!]: '2026-03-04', $cash: { amount: '9', currency: 'USD' } },
      },
      {
        op: 'createRecord', collectionId: refs.events,
        values: { [refs.key!]: refs.a, [refs.date!]: '2026-03-05', $cash: { amount: '2', currency: 'RUB' } },
      },
      {
        op: 'createRecord', collectionId: refs.events,
        values: { [refs.key!]: refs.b, [refs.date!]: '2026-03-05', $cash: { amount: '3', currency: 'USD' } },
      },
    ], context(pool))
    const moneyQuery = {
      collectionId: refs.events, sinceLast, aggregates: [{ key: 'sum', op: 'sum', field: { fieldId: money.cash } }],
    }
    const onlyA = { field: { fieldId: refs.key }, op: 'eq', value: refs.a }
    expect((await runQuery({ ...moneyQuery, filters: [onlyA] }, target)).rows).toEqual([
      { sum: { amount: '2', currency: 'RUB' } },
    ])
    await expect(runQuery(moneyQuery, target)).rejects.toMatchObject({ code: 'MIXED_CURRENCIES' })
  })
})

it('начинает период с последней отметки внутри дня и пересчитывает его после удаления и отмены', async () => {
  await withTemporaryDatabase(async (pool) => {
    const day = '2026-03-05'
    const event = (ref: string, key: string | null, amount: number, anchor = false, date: string | null = day) => ({
      op: 'createRecord', collectionId: '$events', ref,
      values: { $key: key, $date: date, $amount: amount, $anchor: anchor },
    })
    const sinceLastRefs = {
      dateFieldId: '$date', partitionFieldId: '$key', markerFieldId: '$anchor', markerValue: true,
      orderWithinDate: true,
    }
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Периоды внутри дня', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Направления', ref: 'keys' },
      { op: 'createCollection', sectionId: '$section', name: 'События', ref: 'events' },
      { op: 'addField', collectionId: '$events', name: 'Дата события', type: 'date', ref: 'date' },
      { op: 'addField', collectionId: '$events', name: 'Отметка', type: 'boolean', ref: 'anchor' },
      { op: 'addField', collectionId: '$events', name: 'Значение', type: 'integer', ref: 'amount' },
      { op: 'addField', collectionId: '$events', name: 'Направление', type: 'link', targetCollectionId: '$keys', ref: 'key' },
      { op: 'createRecord', collectionId: '$keys', ref: 'a', values: {} },
      { op: 'createRecord', collectionId: '$keys', ref: 'b', values: {} },
      { op: 'createRecord', collectionId: '$keys', ref: 'c', values: {} },
      event('nextDay', '$a', 4, false, '2026-03-06'),
      event('beforeFirst', '$a', 1),
      event('firstMarker', '$a', 10, true),
      event('between', '$a', 2),
      event('secondMarker', '$a', 20, true),
      event('afterSecond', '$a', 3),
      event('backdatedMarker', '$a', 1000, true, '2026-03-04'),
      event('undatedMarker', '$a', 1000, true, null),
      event('withoutMarker', '$b', 7, false, '2026-03-03'),
      event('withoutDatedMarker', '$b', 11, true, null),
      event('beforeOtherMarker', '$c', 8, false, '2026-03-03'),
      event('otherMarker', '$c', 25, true, '2026-03-04'),
      event('afterOtherMarker', '$c', 5),
      event('withoutKey', null, 6, false, '2026-03-03'),
      event('markerWithoutKey', null, 24, true),
      {
        op: 'addComputedField', collectionId: '$keys', ref: 'total', name: 'Сумма событий после отметки',
        computed: {
          sourceCollectionId: '$events', linkFieldId: '$key', aggregate: 'sum', fieldId: '$amount',
          filters: [{ field: { fieldId: '$anchor' }, op: 'eq', value: false }], sinceLast: sinceLastRefs,
        },
      },
    ], context(pool))

    const sinceLast = { dateFieldId: refs.date, partitionFieldId: refs.key, markerFieldId: refs.anchor, markerValue: true }
    const query = { collectionId: refs.events, sinceLast }
    const ordered = { ...query, sinceLast: { ...sinceLast, orderWithinDate: true } }
    const rowIds = async (input: unknown) => new Set((await runQuery(input, { pool })).rows.map(row => row.id))
    const otherKeys = [
      refs.withoutMarker, refs.withoutDatedMarker, refs.otherMarker, refs.afterOtherMarker, refs.withoutKey, refs.markerWithoutKey,
    ]
    const legacy = new Set([refs.beforeFirst, refs.firstMarker, refs.between, refs.secondMarker, refs.afterSecond, refs.nextDay, ...otherKeys])
    const latest = new Set([refs.secondMarker, refs.afterSecond, refs.nextDay, ...otherKeys])
    expect(await rowIds(query)).toEqual(legacy)
    expect(await rowIds({ ...query, sinceLast: { ...sinceLast, orderWithinDate: false } })).toEqual(legacy)
    expect(await rowIds(ordered)).toEqual(latest)
    expect(await rowIds({
      ...ordered, filters: [{ field: { fieldId: refs.anchor }, op: 'eq', value: false }],
    })).toEqual(new Set([refs.afterSecond, refs.nextDay, refs.withoutMarker, refs.afterOtherMarker, refs.withoutKey]))
    expect(await rowIds({ ...ordered, recordIds: [refs.between, refs.afterSecond] })).toEqual(new Set([refs.afterSecond]))

    const computedTotal = async () => (await runQuery({
      collectionId: refs.keys, recordIds: [refs.a], select: [{ key: 'total', field: { fieldId: refs.total } }],
    }, { pool })).rows[0]?.total
    expect(await computedTotal()).toBe('7')

    const removed = await applyPlan([
      { op: 'deleteRecord', collectionId: refs.events, recordId: refs.secondMarker },
    ], context(pool))
    expect(await rowIds(ordered)).toEqual(new Set([refs.firstMarker, refs.between, refs.afterSecond, refs.nextDay, ...otherKeys]))
    expect(await computedTotal()).toBe('9')

    await undoGroup(removed.groupId, context(pool))
    expect(await rowIds(ordered)).toEqual(latest)
    expect(await computedTotal()).toBe('7')
  })
})

it('сравнивает моменты, поддерживает маркеры-выборы и ссылки и проверяет принадлежность UUID', async () => {
  await withTemporaryDatabase(async (pool) => {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Временные отметки', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Наблюдения', ref: 'events' },
      { op: 'createCollection', sectionId: '$section', name: 'Типы отметок', ref: 'targets' },
      { op: 'addField', collectionId: '$events', name: 'Момент', type: 'datetime', ref: 'date' },
      { op: 'addField', collectionId: '$events', name: 'Группа', type: 'choice', ref: 'key' },
      { op: 'addOption', fieldId: '$key', name: 'A', ref: 'a' },
      { op: 'addOption', fieldId: '$key', name: 'Б', ref: 'b' },
      { op: 'addField', collectionId: '$events', name: 'Метка', type: 'choice', ref: 'anchor' },
      { op: 'addOption', fieldId: '$anchor', name: 'Начало', ref: 'start' },
      { op: 'addField', collectionId: '$events', name: 'Тип отметки', type: 'link', targetCollectionId: '$targets', ref: 'link' },
      { op: 'createRecord', collectionId: '$targets', ref: 'linkedStart', values: {} },
      { op: 'createRecord', collectionId: '$targets', ref: 'deletedType', values: {} },
      { op: 'deleteRecord', collectionId: '$targets', recordId: '$deletedType' },
      {
        op: 'createRecord', collectionId: '$events', ref: 'before',
        values: { $date: '2026-03-05T02:29:59Z', $key: '$a' },
      },
      {
        op: 'createRecord', collectionId: '$events', ref: 'sameBefore',
        values: { $date: '2026-03-05T02:30:00Z', $key: '$a' },
      },
      {
        op: 'createRecord', collectionId: '$events', ref: 'boundary',
        values: { $date: '2026-03-05T05:30:00+03:00', $key: '$a', $anchor: '$start', $link: '$linkedStart' },
      },
      {
        op: 'createRecord', collectionId: '$events', ref: 'same',
        values: { $date: '2026-03-05T02:30:00Z', $key: '$a' },
      },
      {
        op: 'createRecord', collectionId: '$events', ref: 'other',
        values: { $date: '2026-03-04T20:00:00Z', $key: '$b' },
      },
    ], context(pool))

    const sinceLast = { dateFieldId: refs.date, partitionFieldId: refs.key, markerFieldId: refs.anchor, markerValue: refs.start }
    const query = { collectionId: refs.events, sinceLast }
    const result = await runQuery(query, { pool })
    expect(result.rows.map(row => row.id)).toEqual([refs.other, refs.same, refs.boundary, refs.sameBefore])
    const ordered = { ...query, sinceLast: { ...sinceLast, orderWithinDate: true } }
    expect((await runQuery(ordered, { pool })).rows.map(row => row.id)).toEqual([refs.other, refs.same, refs.boundary])
    const linked = { ...sinceLast, markerFieldId: refs.link, markerValue: refs.linkedStart }
    expect((await runQuery({ ...query, sinceLast: linked }, { pool })).rows).toEqual(result.rows)

    for (const invalid of [{ dateFieldId: refs.key }, { partitionFieldId: refs.date }, { markerValue: true }]) {
      await expect(runQuery({ ...query, sinceLast: { ...sinceLast, ...invalid } }, { pool }))
        .rejects.toMatchObject({ code: 'VALIDATION' })
    }
    await expect(runQuery({ ...query, sinceLast: { ...sinceLast, markerValue: refs.a } }, { pool }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' })
    for (const invalid of [refs.before, refs.deletedType]) {
      await expect(runQuery({ ...query, sinceLast: { ...linked, markerValue: invalid } }, { pool }))
        .rejects.toMatchObject({ code: 'NOT_FOUND' })
    }

    await withTransaction(pool, tx => tx.execute(sql`
      UPDATE ${table(refs.events!)}
      SET created_at = (SELECT created_at FROM ${table(refs.events!)} WHERE id = ${refs.boundary})
      WHERE id = ${refs.same}
    `))
    await applyPlan([{
      op: 'updateRecord', collectionId: refs.events, recordId: refs.same, values: { [refs.anchor!]: refs.start },
    }], context(pool))
    const lastMarker = [refs.boundary, refs.same].sort().at(-1)
    expect(new Set((await runQuery(ordered, { pool })).rows.map(row => row.id))).toEqual(new Set([refs.other, lastMarker]))
  })
})

it('защищает поля и вариант маркера сохранённого графика', async () => {
  await withTemporaryDatabase(async (pool) => {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'График по периоду', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Наблюдения', ref: 'events' },
      { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'date' },
      { op: 'addField', collectionId: '$events', name: 'Группа', type: 'choice', ref: 'key' },
      { op: 'addField', collectionId: '$events', name: 'Метка', type: 'choice', ref: 'anchor' },
      { op: 'addOption', fieldId: '$anchor', name: 'Начало', ref: 'start' },
    ], context(pool))
    const chart = await saveChart({
      sectionId: refs.section, type: 'number', title: 'Записей в периоде',
      query: {
        collectionId: refs.events, aggregates: [{ key: 'count', op: 'count' }],
        sinceLast: { dateFieldId: refs.date, partitionFieldId: refs.key, markerFieldId: refs.anchor, markerValue: refs.start },
      },
    }, context(pool))
    const chartId = chart.refs.chart
    for (const fieldId of [refs.date, refs.key, refs.anchor]) {
      await expect(applyPlan([{ op: 'archiveField', fieldId }], context(pool)))
        .rejects.toMatchObject({ code: 'DEPENDENCY', details: { chartId } })
    }
    await expect(applyPlan([{ op: 'archiveOption', optionId: refs.start }], context(pool)))
      .rejects.toMatchObject({ code: 'DEPENDENCY', details: { chartId } })
    await removeChart({ chartId }, context(pool))
    await expect(applyPlan([{ op: 'archiveField', fieldId: refs.date }], context(pool))).resolves.toBeDefined()
  })
})
