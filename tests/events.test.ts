import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan, describeCatalog, runQuery, undoGroup } from '../server/engine'
import { withTemporaryDatabase } from './temp-db'

const usd = (amount: string) => ({ amount, currency: 'USD' })
const rub = (amount: string) => ({ amount, currency: 'RUB' })
const date = '2026-03-08'
const local = { timeZone: 'Europe/Moscow', now: new Date('2026-03-08T20:59:58Z') }
const context = (pool: Pool) => ({ pool, clientId: randomUUID(), source: 'Контроль движения', ...local })
const field = (key: string, fieldId: string) => ({ key, field: { fieldId } })

async function fixture(pool: Pool, type: 'date' | 'datetime' = 'date', useUnits = true) {
  const opening = type === 'date' ? date : '2026-03-08T14:00:00+03:00'
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Числа', ref: 'section' },
    { op: 'createCollection', name: 'Объекты', sectionId: '$section', ref: 'owners' },
    { op: 'addField', collectionId: '$owners', ref: 'unit', name: 'Единица', type: 'text' },
    ...['USD', 'USD', 'RUB'].map((unit, i) => ({
      op: 'createRecord', collectionId: '$owners', ref: ['a', 'b', 'c'][i], values: { $unit: unit },
    })),
    { op: 'createCollection', name: 'История', sectionId: '$section', ref: 'events' },
    ...['from', 'to'].map(ref => ({ op: 'addField', name: ref, type: 'link', targetCollectionId: '$owners', collectionId: '$events', ref })),
    ...['total', 'received', 'loss'].map(ref => ({ op: 'addField', type: 'money', name: ref, collectionId: '$events', ref })),
    { op: 'addField', type, name: 'Дата', collectionId: '$events', ref: 'day' },
    { op: 'addField', type: 'boolean', name: 'Отметка', collectionId: '$events', ref: 'mark' },
    { op: 'setEvent', collectionId: '$events', event: {
      dateFieldId: '$day', valueFieldId: '$total',
      transfer: { fromFieldId: '$from', toFieldId: '$to', receivedFieldId: '$received', lossFieldId: '$loss',
        ...(useUnits ? { unitFieldId: '$unit' } : {}) },
    } },
    { op: 'addComputedField', name: 'Итог', collectionId: '$owners', ref: 'sum', computed: {
      aggregate: 'sum', sourceCollectionId: '$events', linkFieldId: '$from', fieldId: '$total',
      sinceLast: { dateFieldId: '$day', partitionFieldId: '$from', markerFieldId: '$mark', markerValue: true, orderWithinDate: true },
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'opening', values: {
      $from: '$a', $total: usd('800'), $day: opening, $mark: true,
    } },
  ], context(pool))
  const ids = refs as { [K in 'events' | 'section' | 'owners' | 'a' | 'b' | 'c' | 'unit' | 'sum' | 'from' | 'to'
    | 'total' | 'received' | 'loss' | 'day' | 'mark']: string }
  const insert = (values: Record<string, unknown>, ref = 'added') => ({
    op: 'createRecord', collectionId: ids.events, ref, values: { [ids.from]: ids.a, [ids.day]: opening, ...values },
  })
  const balances = async (now = local.now) => {
    const { rows, ...boundary } = await runQuery({ collectionId: ids.owners, select: [field('sum', ids.sum)] }, { ...context(pool), now })
    return { sums: [ids.a, ids.b, ids.c].map(id => rows.find(row => row.id === id)?.sum), ...boundary }
  }
  return { ids, insert, balances }
}

it('меняет направление одной строки без повторного списания, не включает стороны в оборот и отменяет правку', async () => {
  await withTemporaryDatabase(async (pool) => {
    const { ids, balances, insert } = await fixture(pool)
    const { refs } = await applyPlan([insert({ [ids.total]: usd('-500') })], context(pool))
    const update = (values: Record<string, unknown>) => ({
      op: 'updateRecord', collectionId: ids.events, recordId: refs.added, values,
    })
    expect((await balances()).sums).toEqual([usd('300'), null, null])
    await expect(applyPlan([update({ [ids.to]: ids.c })], context(pool))).rejects.toThrow('разных единицах')
    await expect(applyPlan([update({ [ids.to]: ids.c, [ids.received]: usd('41000') })], context(pool))).rejects.toThrow('единицы')
    const change = await applyPlan([update({ [ids.to]: ids.c }), update({ [ids.received]: rub('41000') })], context(pool))
    expect((await balances()).sums).toEqual([usd('300'), null, rub('41000')])
    const original = await runQuery({
      collectionId: ids.events, recordIds: [refs.added], select: [field('day', ids.day), field('total', ids.total)],
    }, context(pool))
    expect(original.rows).toEqual([{ id: refs.added, day: date, total: usd('-500'), version: 3 }])
    const details = await runQuery({
      collectionId: ids.events, movements: true, select: [field('total', ids.total), field('from', ids.from), field('to', ids.to)],
      filters: [{ field: { fieldId: ids.from }, op: 'eq', value: ids.c }],
    }, context(pool))
    expect(details.rows).toMatchObject([{ id: refs.added, from: { id: ids.a }, to: { id: ids.c }, total: usd('-500') }])
    const both = await runQuery({ collectionId: ids.events, movements: true }, context(pool))
    expect(both.rows).toHaveLength(2)
    const net = { collectionId: ids.events, movements: true, aggregates: [{ op: 'sum', ...field('net', ids.total) }] }
    await expect(runQuery(net, context(pool))).rejects.toMatchObject({ code: 'MIXED_CURRENCIES' })
    expect((await runQuery({ ...net, excludeMarked: true }, context(pool))).rows).toEqual([{ net: usd('800') }])
    const filtered = await runQuery({
      collectionId: ids.events, filters: [{ field: { fieldId: ids.total }, op: 'lt', value: usd('0') }],
    }, context(pool))
    expect(filtered.rows).toEqual([])
    await expect(applyPlan([{
      op: 'updateRecord', collectionId: ids.owners, recordId: ids.c, values: { [ids.unit]: 'USD' },
    }], context(pool))).rejects.toThrow('единицы')
    await undoGroup(change.groupId, context(pool))
    expect((await balances()).sums).toEqual([usd('300'), null, null])
    expect((await runQuery({ collectionId: ids.events }, context(pool))).rows).toHaveLength(2)
  })
})

it('сверяет обе стороны, отдельную потерю и единицы без округления', async () => {
  await withTemporaryDatabase(async (pool) => {
    const { ids, balances, insert } = await fixture(pool)
    const common = { [ids.total]: usd('-20'), [ids.to]: ids.b }
    for (const extra of [
      { [ids.received]: usd('19.99999999999999999999') }, { [ids.loss]: rub('2') }, { [ids.loss]: usd('-1') },
      { [ids.to]: ids.a }, { [ids.total]: usd('20') }, { [ids.received]: usd('0') },
      { [ids.loss]: usd('20') }, { [ids.to]: null, [ids.received]: usd('20') }, { [ids.from]: null },
    ]) {
      await expect(applyPlan([insert({ ...common, ...extra })], context(pool))).rejects.toMatchObject({ code: 'VALIDATION' })
    }
    await applyPlan([
      insert(common, 'normal'), insert({ ...common, [ids.loss]: usd('2'), [ids.received]: usd('18') }, 'exact'),
      insert({ ...common, [ids.loss]: usd('0.01') }),
    ], context(pool))
    expect((await balances()).sums).toEqual([usd('740'), usd('57.99'), null])
  })
})

it('отсекает будущую отметку до выбора начала, учитывает местную полночь и валюты независимо', async () => {
  await withTemporaryDatabase(async (pool) => {
    const { ids, balances, insert } = await fixture(pool, 'date', false)
    const next = '2026-03-09'
    await applyPlan([
      insert({ [ids.total]: rub('10'), [ids.mark]: true }, 'secondUnit'),
      insert({ [ids.total]: usd('-20'), [ids.to]: ids.b }, 'transfer'),
      insert({ [ids.from]: ids.b, [ids.total]: usd('8'), [ids.mark]: true }, 'newStart'),
      insert({ [ids.total]: usd('640'), [ids.day]: next, [ids.mark]: true }, 'tomorrow'),
      insert({ [ids.total]: usd('-12'), [ids.to]: ids.b, [ids.day]: next }, 'later'),
    ], context(pool))
    const midnight = new Date('2026-03-08T21:00:00Z')
    expect(await balances()).toMatchObject({
      sums: [[rub('10'), usd('780')], usd('8'), null], nextChangeAt: midnight.toISOString(), serverNow: local.now.toISOString(),
    })
    expect((await balances(midnight)).sums).toEqual([[rub('10'), usd('628')], usd('20'), null])
    const read = { collectionId: ids.events, select: [field('date', ids.day)] }
    const raw = await runQuery(read, context(pool))
    expect(raw.rows).toHaveLength(6)
    expect(raw.plannedIds).toHaveLength(2)
    expect((await runQuery({ ...read, timeline: 'future' }, context(pool))).rows).toHaveLength(2)
    const count = { collectionId: ids.events, aggregates: [{ op: 'count', key: 'total' }] }
    expect((await runQuery(count, context(pool))).rows).toEqual([{ total: '4' }])
    expect((await runQuery({ ...count, timeline: 'all' }, context(pool))).rows).toEqual([{ total: '6' }])
  })
})

it('применяет datetime в нужный момент и сообщает ближайшее время обновления', async () => {
  await withTemporaryDatabase(async (pool) => {
    const { ids, balances, insert } = await fixture(pool, 'datetime')
    const at = new Date('2026-03-08T20:59:59.125Z')
    await applyPlan([insert({ [ids.total]: usd('-1'), [ids.day]: at.toISOString() })], context(pool))
    expect(await balances()).toMatchObject({ sums: [usd('800'), null, null], nextChangeAt: at.toISOString() })
    expect(await balances(at)).toMatchObject({ sums: [usd('799'), null, null], nextChangeAt: '2026-03-08T21:00:00.000Z' })
  })
})

it('защищает вложенные роли и зависимости настроенного события в чате', async () => {
  await withTemporaryDatabase(async (pool) => {
    const { ids } = await fixture(pool)
    const [chat] = await db(pool).insert(chats).values({ sectionId: ids.section, title: 'Проверка' }).returning()
    const ctx = () => ({ ...context(pool), scope: { chatId: chat!.id, sectionId: ids.section } })
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Другой', ref: 'other' },
      { op: 'createCollection', name: 'Строки', sectionId: '$other', ref: 'records' },
      { op: 'addField', type: 'money', collectionId: '$records', name: 'Величина', ref: 'foreign' },
    ], context(pool))
    const { event } = (await describeCatalog(ctx())).collections.find(c => c.id === ids.events)!
    for (const fieldId of [ids.day, ids.total, ids.to, ids.unit]) {
      await expect(applyPlan([{ op: 'archiveField', fieldId }], ctx())).rejects.toMatchObject({ code: 'DEPENDENCY' })
    }
    for (const foreign of [refs.foreign, randomUUID()]) {
      await expect(applyPlan([{
        op: 'setEvent', collectionId: ids.events, event: { ...event, transfer: { ...event!.transfer, receivedFieldId: foreign } },
      }], ctx())).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    }
    await expect(applyPlan([{ op: 'setEvent', collectionId: ids.events, event: null }], ctx()))
      .rejects.toMatchObject({ code: 'DEPENDENCY' })
    expect((await describeCatalog(ctx())).collections.find(c => c.id === ids.events)?.event).toEqual(event)
  })
})

it('требует фактическую вторую величину и не складывает разные единицы без группировки', async () => {
  await withTemporaryDatabase(async (pool) => {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Проект', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Задачи', ref: 'o' },
      { op: 'createRecord', collectionId: '$o', ref: 'a', values: {} },
      { op: 'createRecord', collectionId: '$o', ref: 'b', values: {} },
      { op: 'createCollection', sectionId: '$s', name: 'Работы', ref: 't' },
      ...['old', 'next'].map(ref => ({ op: 'addField', collectionId: '$t', name: ref, ref, type: 'link', targetCollectionId: '$o' })),
      { op: 'addField', collectionId: '$t', type: 'decimal', name: 'Длительность', unit: 'ч', ref: 'time' },
      { op: 'addField', collectionId: '$t', type: 'decimal', name: 'Объём', unit: 'ед.', ref: 'units' },
      { op: 'setEvent', collectionId: '$t', event: { valueFieldId: '$time', transfer: {
        fromFieldId: '$old', toFieldId: '$next', receivedFieldId: '$units',
      } } },
      { op: 'addComputedField', collectionId: '$o', name: 'Сумма', ref: 'sum', computed: {
        aggregate: 'sum', fieldId: '$time', linkFieldId: '$old', sourceCollectionId: '$t',
      } },
    ], context(pool))
    const entry = {
      op: 'createRecord', collectionId: refs.t, values: { [refs.time!]: '-2', [refs.old!]: refs.a, [refs.next!]: refs.b },
    }
    await expect(applyPlan([entry], context(pool))).rejects.toThrow('разных единицах')
    await applyPlan([{ ...entry, values: { ...entry.values, [refs.units!]: '9' } }], context(pool))
    const result = await runQuery({ collectionId: refs.o, select: [field('sum', refs.sum!)] }, context(pool))
    expect(result.rows.find(row => row.id === refs.a)?.sum).toBe('-2')
    expect(result.rows.find(row => row.id === refs.b)?.sum).toBe('9')
    expect(result.columns[0]?.unit).toBeFalsy()
    for (const offset of [0, 1]) {
      await expect(runQuery({
        collectionId: refs.t, movements: true, aggregates: [{ ...field('net', refs.time!), op: 'sum' }], offset,
      }, context(pool))).rejects.toThrow('разные единицы')
    }
  })
})

it('возвращает настроенную таблицу из архива и восстанавливает границу её запросов', async () => {
  await withTemporaryDatabase(async (pool) => {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Формы', ref: 's' },
      { op: 'createCollection', name: 'История', sectionId: '$s', ref: 'c' },
      { op: 'addField', collectionId: '$c', name: 'Когда', type: 'date', ref: 'd' },
      { op: 'setEvent', collectionId: '$c', event: { dateFieldId: '$d' } },
      { op: 'createRecord', collectionId: '$c', values: { $d: '2026-03-10' }, ref: 'later' },
    ], context(pool))
    const { groupId } = await applyPlan([{ op: 'archiveCollection', collectionId: refs.c }], context(pool))
    await undoGroup(groupId, context(pool))
    expect((await runQuery({ collectionId: refs.c }, context(pool))).plannedIds).toEqual([refs.later])
  })
})
