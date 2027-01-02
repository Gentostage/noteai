import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { Client } from 'pg'
import { expect, it, vi } from 'vitest'
import { db } from '../server/db'
import { journal } from '../server/db/schema'
import { applyPlan, changeRecords, readRecordSelection, runQuery, undoGroup } from '../server/engine'
import { column, currencyColumn, table } from '../server/engine/names'
import type { RecordBatch, RecordSelection } from '../shared/record-batch'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест нескольких записей' })

async function fixture(name: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Заказы', ref: 'orders' },
    { op: 'createCollection', sectionId: '$section', name: 'Позиции', ref: 'items' },
    { op: 'createCollection', sectionId: '$section', name: 'Комментарий к позиции', ref: 'comments' },
    { op: 'addField', collectionId: '$orders', name: 'Название', type: 'text', required: true, ref: 'title' },
    { op: 'setTitleField', collectionId: '$orders', fieldId: '$title' },
    { op: 'addField', collectionId: '$orders', name: 'Стоимость', type: 'money', required: true, ref: 'money' },
    { op: 'addField', collectionId: '$orders', name: 'Статус', type: 'choice', ref: 'status' },
    { op: 'addField', collectionId: '$orders', name: 'Связанный заказ', type: 'link', targetCollectionId: '$orders', ref: 'related' },
    { op: 'addField', collectionId: '$items', name: 'Название', type: 'text', ref: 'itemTitle' },
    { op: 'addField', collectionId: '$items', name: 'Заказ', type: 'link', targetCollectionId: '$orders', ref: 'order' },
    { op: 'setInside', fieldId: '$order', inside: {} },
    { op: 'addField', collectionId: '$comments', name: 'Позиция', type: 'link', targetCollectionId: '$items', ref: 'commentOn' },
    { op: 'createRecord', collectionId: '$orders', ref: 'first', values: { $title: 'Первый заказ', $money: { amount: '10.05', currency: 'EUR' } } },
    { op: 'createRecord', collectionId: '$orders', ref: 'second', values: { $title: 'Второй заказ', $money: { amount: '74.02', currency: 'USD' } } },
    { op: 'createRecord', collectionId: '$items', ref: 'firstItem', values: { $itemTitle: 'Синяя позиция', $order: '$first' } },
    { op: 'createRecord', collectionId: '$items', ref: 'secondItem', values: { $itemTitle: 'Белая позиция', $order: '$second' } },
  ], context())
  const collectionId = refs.orders!
  const ids = [refs.first!, refs.second!]
  const selection = (recordIds = ids) => readRecordSelection({ collectionId, recordIds }, { pool })
  function targets(state: RecordSelection) {
    return state.records.map(({ id, version }) => ({ id, expectedVersion: version }))
  }
  const remove = (state: RecordSelection): RecordBatch => ({ collectionId, op: 'delete', revision: state.revision, records: targets(state) })
  return { refs, collectionId, ids, selection, targets, remove }
}

it('проверяет версии, поля, ссылки и обязательность, создаёт один вариант и повторяет прежнюю квитанцию', async () => {
  const { refs, ids, collectionId, selection, targets } = await fixture('Массовая правка')
  const initial = await selection()
  const update = { collectionId, records: targets(initial), op: 'update' as const }
  const read = async () => (await runQuery({ collectionId, select: ['money', 'status', 'related']
    .map(key => ({ key, field: { fieldId: refs[key] } })) }, { pool })).rows
  const original = await read()
  const money = { amount: '9007199254740993.1976', currency: 'EUR' }
  const notices = vi.fn()
  const request = { ...context(), onCommit: notices }
  const payload = { ...update, fieldId: refs.money, value: money }
  const result = await changeRecords(payload, request)
  expect(await changeRecords(payload, request)).toEqual(result)
  expect(notices).toHaveBeenCalledTimes(1)
  expect(await read()).toMatchObject([{ money, version: 2 }, { money, version: 2 }])
  expect(await db(pool).select().from(journal).where(eq(journal.groupId, result.groupId))).toHaveLength(2)

  // Первая запись имеет версию из запроса, у второй версия уже сменилась.
  const current = targets(await selection())
  await expect(changeRecords({ ...update, records: [current[0]!, update.records[1]!], fieldId: refs.status, newOption: 'Принят' }, context()))
    .rejects.toMatchObject({ code: 'CONFLICT', details: { id: ids[1] } })
  expect(targets(await selection())).toEqual(current)
  await expect(changeRecords({ ...update, records: current, fieldId: refs.money, value: null }, context()))
    .rejects.toMatchObject({ code: 'VALIDATION', details: { fieldId: refs.money } })
  await expect(changeRecords({ ...update, records: current, fieldId: refs.related, value: randomUUID() }, context()))
    .rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect(await read()).toMatchObject([{ money, status: null, related: null, version: 2 }, { money, status: null, related: null, version: 2 }])

  const choice = await changeRecords({ ...update, records: current, fieldId: refs.status, newOption: 'Принят' }, context())
  const status = { id: choice.refs.option, label: 'Принят' }
  expect(await read()).toMatchObject([{ status, version: 3 }, { status, version: 3 }])
  expect((await db(pool).select().from(journal).where(eq(journal.groupId, choice.groupId))).map(row => row.kind).sort())
    .toEqual(['option', 'record', 'record'])
  await undoGroup(choice.groupId, context())
  expect(await read()).toMatchObject([{ status: null, version: 4 }, { status: null, version: 4 }])
  const linked = await changeRecords({ ...update, records: targets(await selection()), fieldId: refs.related, value: ids[0] }, context())
  expect(await read()).toMatchObject([{ related: { id: ids[0] } }, { related: { id: ids[0] } }])
  await undoGroup(linked.groupId, context())
  expect(await read()).toEqual(original.map(row => ({ ...row, money, version: 6 })))
})

it('сверяет владельцев строк после подтверждения и называет запись, на которую ссылаются извне', async () => {
  const { refs, collectionId, ids, selection, remove } = await fixture('Массовое удаление')
  const before = await selection()
  expect(before.total).toBe(2)
  expect((await selection(ids.toReversed())).revision).toBe(before.revision)
  await applyPlan([
    { op: 'updateRecord', collectionId: refs.items, recordId: refs.firstItem, expectedVersion: 1, values: { [refs.order!]: ids[1] } },
  ], context())
  await expect(changeRecords(remove(before), context())).rejects.toMatchObject({ code: 'CONFLICT' })
  const current = await selection()
  expect(current).toMatchObject({ records: before.records, total: before.total })
  expect(current.revision).not.toBe(before.revision)

  const { refs: comment } = await applyPlan([
    { op: 'createRecord', collectionId: refs.comments, ref: 'comment', values: { [refs.commentOn!]: refs.firstItem } },
  ], context())
  await expect(changeRecords(remove(current), context())).rejects.toMatchObject({
    code: 'DEPENDENCY', message: expect.stringContaining('Синяя позиция'),
    details: { collectionId: refs.items, recordId: refs.firstItem },
  })
  expect(await selection()).toEqual(current)
  await applyPlan([{ op: 'deleteRecord', collectionId: refs.comments, recordId: comment.comment }], context())
  // Внутренние ссылки не остаются в живых записях. Отмена возвращает даже взаимные ссылки.
  await applyPlan([
    { op: 'updateRecord', collectionId, recordId: ids[0], values: { [refs.related!]: ids[1] } },
    { op: 'updateRecord', collectionId, recordId: ids[1], values: { [refs.related!]: ids[0] } },
  ], context())
  const request = context()
  const input = remove(await selection())
  const result = await changeRecords(input, request)
  expect(await changeRecords(input, request)).toEqual(result)
  expect(await selection()).toMatchObject({ records: [], total: 0 })
  expect(await db(pool).select().from(journal).where(eq(journal.groupId, result.groupId))).toHaveLength(4)
  await undoGroup(result.groupId, context())
  expect(await selection()).toMatchObject({ records: ids.map(id => ({ id, version: 4 })), total: 2 })
  expect((await runQuery({ collectionId, recordIds: ids, select: [{ key: 'other', field: { fieldId: refs.related } }] }, { pool })).rows)
    .toEqual(expect.arrayContaining([{ id: ids[0], version: 4, other: { id: ids[1], label: 'Второй заказ' } },
      { id: ids[1], version: 4, other: { id: ids[0], label: 'Первый заказ' } }]))
})

it('при более поздней правке одной записи оставляет всю группу без отмены', async () => {
  const { refs, collectionId, ids, selection, targets } = await fixture('Конфликт отмены')
  const updated = await changeRecords({
    collectionId, records: targets(await selection()), op: 'update', fieldId: refs.money, value: { amount: '91.75', currency: 'EUR' },
  }, context())
  await applyPlan([{ op: 'updateRecord', collectionId, recordId: ids[1], values: { [refs.title!]: 'Изменённый заказ' } }], context())
  const before = await selection()
  await expect(undoGroup(updated.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT', details: { id: ids[1] } })
  expect(await selection()).toEqual(before)
})

it('ручной clientId с префиксом массовой операции не возвращает её квитанцию', async () => {
  const { refs, collectionId, ids, selection, targets } = await fixture('Квитанции записей')
  const request = context()
  const plain = { ...request, clientId: `records:${request.clientId}` }
  const { groupId } = await applyPlan([{
    op: 'updateRecord', collectionId, recordId: ids[1], values: { [refs.title!]: 'Новое название' },
  }], plain)
  await expect(changeRecords({
    collectionId, records: targets(await selection()), op: 'update', fieldId: refs.money, value: { amount: '91.75', currency: 'EUR' },
  }, request)).rejects.toMatchObject({ code: 'CONFLICT' })
  const steps = await db(pool).select().from(journal).where(eq(journal.groupId, groupId))
  expect(steps[0]!.after).not.toHaveProperty('recordBatch')
  await undoGroup(groupId, context())
})

async function measure<T>(operation: () => Promise<T>) {
  const driver = vi.spyOn(Client.prototype, 'query')
  try {
    const result = await operation()
    return { result, statements: driver.mock.calls.length }
  }
  finally { driver.mockRestore() }
}

it('правит и удаляет 500 записей со всеми строками внутри, отменяя обе операции пакетно', async () => {
  const { refs, collectionId, selection, targets, remove } = await fixture('Пакет SQL')
  const generated = (await db(pool).execute<{ id: string }>(sql`
    INSERT INTO ${table(collectionId)} (${column(refs.title!)}, ${column(refs.money!)}, ${currencyColumn(refs.money!)})
    SELECT 'Заказ ' || i, i, 'EUR' FROM generate_series(1, 500) i RETURNING id
  `)).rows.map(({ id }) => id)
  await db(pool).execute(sql`INSERT INTO ${table(refs.items!)} (${column(refs.order!)})
    SELECT id FROM unnest(${sql.param(generated)}::uuid[]) AS owners(id) CROSS JOIN generate_series(1, 3)`)
  await expect(selection([...generated, refs.first!])).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(selection([generated[0]!, generated[0]!])).rejects.toMatchObject({ code: 'VALIDATION' })
  const sampleCounts = async (recordIds: string[], expectedParts: number) => {
    const selected = await measure(() => selection(recordIds))
    expect(selected.result).toMatchObject({ total: expectedParts })
    const fieldId = refs.money!
    const payload = { collectionId, records: targets(selected.result), op: 'update', fieldId, value: { amount: '123.45', currency: 'USD' } }
    const updated = await measure(() => changeRecords(payload, context()))
    const updateUndo = await measure(() => undoGroup(updated.result.groupId, context()))
    const present = await selection(recordIds)
    const deleted = await measure(() => changeRecords(remove(present), context()))
    expect(await selection(recordIds)).toMatchObject({ records: [], total: 0 })
    expect(await db(pool).select({ kind: journal.kind }).from(journal).where(eq(journal.groupId, deleted.result.groupId)))
      .toHaveLength(recordIds.length + expectedParts)
    const deleteUndo = await measure(() => undoGroup(deleted.result.groupId, context()))
    expect(await selection(recordIds)).toMatchObject({ records: recordIds.map(id => ({ id, version: 5 })), total: expectedParts })
    return [selected, updated, updateUndo, deleted, deleteUndo].map(item => item.statements)
  }
  const small = await sampleCounts([refs.first!, refs.second!], 2)
  const large = await sampleCounts(generated, 1500)
  expect(large.every((count, i) => count <= small[i]! + 3)).toBe(true)
})
