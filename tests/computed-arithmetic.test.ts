import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { Client, type QueryConfig } from 'pg'
import { expect, it, vi } from 'vitest'
import { db } from '../server/db'
import { fields } from '../server/db/schema'
import { applyPlan, describeCatalog, runQuery, undoGroup } from '../server/engine'
import { formatCell } from '../shared/format'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест арифметики строк' })
const create = (name: string) => [
  { op: 'createSection', name, ref: 'section' },
  { op: 'createCollection', sectionId: '$section', name, ref: 'items' },
]
const field = (ref: string, type: string, unit?: string) =>
  ({ op: 'addField', collectionId: '$items', ref, name: ref, type, unit })
const expression = (ref: string, op: string, leftId: string, rightId: string, collectionId = '$items') => ({
  op: 'setFormula', collectionId, ref, name: ref,
  formula: { op, left: { op: 'field', fieldId: leftId }, right: { op: 'field', fieldId: rightId } },
})
const read = (ids: Record<string, string>, ...keys: string[]) => runQuery({
  collectionId: ids.items, select: keys.map(key => ({ key, field: { fieldId: ids[key] } })),
}, { pool })
const money = (amount: string, currency = 'RUB') => ({ amount, currency })

it('вычитает посещения из лимита, пересчитывает через ссылку после переноса занятия и отмены', async () => {
  const { refs: ids } = await applyPlan([
    ...create('Абонементы'),
    field('limit', 'integer', 'занятий'),
    { op: 'createCollection', sectionId: '$section', name: 'Занятия', ref: 'visits' },
    { op: 'addField', collectionId: '$visits', type: 'link', targetCollectionId: '$items', name: 'Абонемент', ref: 'pass' },
    { op: 'createRecord', collectionId: '$items', ref: 'a', values: { $limit: 8 } },
    { op: 'createRecord', collectionId: '$items', ref: 'b', values: { $limit: 3 } },
    { op: 'createRecord', collectionId: '$items', ref: 'empty', values: {} },
    { op: 'createRecord', collectionId: '$visits', ref: 'one', values: { $pass: '$a' } },
    { op: 'createRecord', collectionId: '$visits', ref: 'two', values: { $pass: '$a' } },
    { op: 'createRecord', collectionId: '$visits', ref: 'none', values: {} },
    {
      op: 'addComputedField', collectionId: '$items', name: 'Посещено', ref: 'used',
      computed: { sourceCollectionId: '$visits', linkFieldId: '$pass', aggregate: 'count' },
    },
    expression('remaining', 'subtract', '$limit', '$used'),
    expression('fraction', 'divide', '$remaining', '$limit'),
    expression('usedFraction', 'divide', '$used', '$limit'),
  ], context())

  const query = vi.spyOn(Client.prototype, 'query')
  try {
    const { rows, columns } = await read(ids, 'fraction', 'remaining')
    expect(columns).toEqual([{ key: 'fraction', type: 'decimal' }, { key: 'remaining', type: 'decimal', unit: 'занятий' }])
    expect(rows).toEqual(expect.arrayContaining([
      { id: ids.a, version: 1, remaining: '6', fraction: '0.75' },
      { id: ids.b, version: 1, remaining: '3', fraction: '1' },
      { id: ids.empty, version: 1, remaining: null, fraction: null },
    ]))
    const statements = query.mock.calls.map(([statement]: [string | QueryConfig, ...unknown[]]) =>
      typeof statement === 'string' ? statement : statement.text)
    expect(statements.filter(sql => /\bcount\s*\(/i.test(sql))).toHaveLength(1)
    expect(statements.filter(sql => sql.includes('jsonb_to_recordset'))).toHaveLength(2)
  }
  finally { query.mockRestore() }

  const used = await read(ids, 'usedFraction')
  expect(used.columns).toEqual([{ key: 'usedFraction', type: 'decimal' }])
  expect(used.rows.find(row => row.id === ids.a)?.usedFraction).toBe('0.25')
  const throughLink = () => runQuery({
    collectionId: ids.visits,
    select: ['x', 'copy'].map(key => ({ key, field: { via: ids.pass, fieldId: ids.remaining } })),
  }, { pool })
  const transfer = await applyPlan([{
    op: 'updateRecord', collectionId: ids.visits, recordId: ids.two, values: { [ids.pass!]: ids.b },
  }], context())
  expect((await throughLink()).rows).toEqual(expect.arrayContaining([
    { id: ids.one, version: 1, x: '7', copy: '7' },
    { id: ids.two, version: 2, x: '2', copy: '2' },
    { id: ids.none, version: 1, x: null, copy: null },
  ]))
  await undoGroup(transfer.groupId, context())
  expect((await throughLink()).rows.filter(row => row.x === '6' && row.copy === '6')).toHaveLength(2)
  for (const fieldId of [ids.used, ids.limit, ids.remaining]) {
    await expect(applyPlan([{ op: 'archiveField', fieldId }], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  }
})

it('считает цепочку без потери точности, показывает ошибку только в затронутых ячейках', async () => {
  const { refs } = await applyPlan([
    ...create('Расценки'), field('price', 'money'), field('fee', 'money'), field('factor', 'decimal'),
    expression('total', 'add', '$price', '$fee'),
    expression('scaled', 'multiply', '$factor', '$total'),
    expression('portion', 'divide', '$scaled', '$fee'),
    expression('unitPrice', 'divide', '$price', '$factor'),
    expression('diff', 'subtract', '$unitPrice', '$price'),
    { op: 'createRecord', collectionId: '$items', ref: 'big',
      values: { $price: money('123456789012345678901.01'), $fee: money('0.02'), $factor: '0.1' } },
    { op: 'createRecord', collectionId: '$items', ref: 'zero',
      values: { $price: money('1'), $fee: money('0.25'), $factor: '0' } },
    { op: 'createRecord', collectionId: '$items', ref: 'mixed',
      values: { $price: money('2', 'EUR'), $fee: money('0.5'), $factor: '0.5' } },
    { op: 'createRecord', collectionId: '$items', ref: 'partial', values: { $price: money('0.5') } },
  ], context())
  const { rows } = await read(refs, 'diff', 'portion', 'total', 'scaled', 'unitPrice')
  const mixed = { error: 'MIXED_CURRENCIES' }
  const zero = { error: 'DIVISION_BY_ZERO' }
  expect(rows.find(row => row.id === refs.big)).toMatchObject({
    total: money('123456789012345678901.03'), scaled: money('12345678901234567890.103'),
    unitPrice: money('1234567890123456789010.1'), diff: money('1111111101111111110109.09'),
    portion: '617283945061728394505.15',
  })
  expect(rows.find(row => row.id === refs.zero)).toMatchObject({
    total: money('1.25'), scaled: money('0'), portion: '0', unitPrice: zero, diff: zero,
  })
  expect(rows.find(row => row.id === refs.mixed)).toMatchObject({
    total: mixed, scaled: mixed, portion: mixed, unitPrice: money('4', 'EUR'), diff: money('2', 'EUR'),
  })
  expect(rows.find(row => row.id === refs.partial)).toMatchObject({ total: null, scaled: null, unitPrice: null })
  expect(formatCell(rows.find(row => row.id === refs.zero)!.diff, { type: 'money' })).toBe('Деление на ноль')
  expect(formatCell(rows.find(row => row.id === refs.mixed)!.portion, { type: 'decimal' })).toBe('Разные валюты')
})

it('масштабирует каждую валюту свода раздельно, не подбирает валюту для разности', async () => {
  const { refs } = await applyPlan([
    ...create('Поставки'), field('quantity', 'integer'), field('paid', 'money'),
    { op: 'createCollection', sectionId: '$section', name: 'Счета поставщика', ref: 'bills' },
    { op: 'addField', collectionId: '$bills', type: 'link', targetCollectionId: '$items', name: 'Поставка', ref: 'delivery' },
    { op: 'addField', collectionId: '$bills', type: 'money', name: 'Итого', ref: 'price' },
    { op: 'createRecord', collectionId: '$items', ref: 'a', values: { $quantity: 2, $paid: money('24') } },
    ...[money('24'), money('10', 'EUR')].map($price => ({
      op: 'createRecord', collectionId: '$bills', values: { $delivery: '$a', $price },
    })),
    {
      op: 'addComputedField', collectionId: '$items', name: 'Стоимость', ref: 'total',
      computed: { sourceCollectionId: '$bills', linkFieldId: '$delivery', aggregate: 'sum', fieldId: '$price' },
    },
    expression('perUnit', 'divide', '$total', '$quantity'),
    expression('debt', 'subtract', '$total', '$paid'),
  ], context())
  expect((await read(refs, 'perUnit', 'debt')).rows).toMatchObject([{
    perUnit: [money('5', 'EUR'), money('12')], debt: { error: 'MIXED_CURRENCIES' },
  }])
})

it('не принимает произвольные формулы, несовместимые типы и единицы, чужие поля, ссылки на себя и вперёд', async () => {
  const { refs } = await applyPlan([
    ...create('Измерения'), field('weight', 'decimal', 'кг'), field('width', 'integer', 'м'),
    field('amount', 'money'), field('label', 'text'), field('rate', 'decimal'),
    { op: 'createCollection', sectionId: '$section', name: 'Ещё', ref: 'other' },
    { op: 'addField', collectionId: '$other', name: 'Длина', type: 'integer', unit: 'м', ref: 'foreign' },
  ], context())
  for (const [op, left, right] of [
    ['add', 'weight', 'width'], ['subtract', 'weight', 'rate'], ['multiply', 'weight', 'width'],
    ['divide', 'weight', 'width'], ['add', 'amount', 'rate'], ['multiply', 'amount', 'amount'],
    ['divide', 'weight', 'amount'], ['add', 'label', 'label'], ['power', 'rate', 'rate'],
  ] as const) {
    await expect(applyPlan([expression('bad', op, refs[left]!, refs[right]!, refs.items)], context()))
      .rejects.toMatchObject({ code: 'VALIDATION' })
  }
  await expect(applyPlan([expression('bad', 'add', refs.width!, refs.foreign!, refs.items)], context()))
    .rejects.toMatchObject({ code: 'NOT_FOUND' })
  await expect(applyPlan([expression('bad', 'add', refs.rate!, '$bad', refs.items)], context()))
    .rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/Цикл/) })
  await expect(applyPlan([
    expression('first', 'add', refs.rate!, '$second', refs.items),
    expression('second', 'add', refs.rate!, '$first', refs.items),
  ], context())).rejects.toMatchObject({ code: 'NOT_FOUND', details: { ref: '$second' } })
  expect((await describeCatalog({ pool })).fields.some(f => f.collectionId === refs.items && f.computed)).toBe(false)
})

it('защищает чтение от цикла в сохранённых описаниях', async () => {
  const { refs } = await applyPlan([
    ...create('Ошибочные описания'), field('x', 'decimal'),
    expression('a', 'add', '$x', '$x'), expression('b', 'multiply', '$a', '$x'),
  ], context())
  const table = db(pool)
  await table.update(fields).set({
    computed: { op: 'add', left: { op: 'field', fieldId: refs.b! }, right: { op: 'field', fieldId: refs.x! } },
  })
    .where(eq(fields.id, refs.a!))
  try {
    await expect(read(refs, 'b')).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/Цикл/) })
  }
  finally {
    await table.update(fields).set({
      computed: { op: 'add', left: { op: 'field', fieldId: refs.x! }, right: { op: 'field', fieldId: refs.x! } },
    })
      .where(eq(fields.id, refs.a!))
  }
})

it('сохраняет расчёт при переименовании, запрещает запись и отменяет создание без изменения исходных данных', async () => {
  const { refs } = await applyPlan([
    ...create('Раскрой'), field('width', 'integer', 'см'), field('factor', 'integer'),
    { op: 'createRecord', collectionId: '$items', values: { $width: 2000000000, $factor: 3 } },
  ], context())
  const addition = await applyPlan([expression('scaled', 'multiply', refs.width!, refs.factor!, refs.items)], context())
  const ids = { ...refs, ...addition.refs }
  await applyPlan([{ op: 'renameField', fieldId: refs.width, name: 'Ширина' }], context())
  const { columns, rows } = await read(ids, 'scaled')
  expect(columns).toEqual([{ key: 'scaled', type: 'decimal', unit: 'см' }])
  expect(rows).toMatchObject([{ scaled: '6000000000' }])
  await expect(applyPlan([
    { op: 'createRecord', collectionId: ids.items, values: { [ids.scaled!]: '12' } },
  ], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  await undoGroup(addition.groupId, context())
  await expect(read(ids, 'scaled')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect((await read(ids, 'factor', 'width')).rows).toMatchObject([{ factor: 3, width: 2000000000 }])
})
