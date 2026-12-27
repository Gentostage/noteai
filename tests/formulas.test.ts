import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { Client, type QueryConfig } from 'pg'
import { expect, it, vi } from 'vitest'
import { callTool, specs } from '../server/assistant/tools'
import { db } from '../server/db'
import { chats, journal } from '../server/db/schema'
import { applyPlan, changeWidgets, describeCatalog, readOverview, runQuery, undoGroup } from '../server/engine'
import { column, table } from '../server/engine/names'
import { formatCell } from '../shared/format'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, source: 'Тест формулы', clientId: randomUUID() })
const schema = (name: string) => [
  { op: 'createSection', name, ref: 'section' },
  { op: 'createCollection', sectionId: '$section', name, ref: 'items' },
]
const field = (ref: string, type = 'decimal', unit?: string) =>
  ({ op: 'addField', collectionId: '$items', name: ref, ref, type, unit })
const cell = (fieldId: string, via?: string) => ({ op: 'field', fieldId, via })
const value = (value: unknown, unit?: string) => ({ op: 'value', value, unit })
const first = (...items: unknown[]) => ({ op: 'firstOf', items })
const binary = (op: string, left: unknown, right: unknown) => ({ op, left, right })
const round = (value: unknown, scale: number) => ({ op: 'round', value, scale })
const formula = (ref: string, formula: unknown, collectionId = '$items') =>
  ({ op: 'setFormula', collectionId, name: ref, ref, formula })
const read = (ids: Record<string, string>, ...names: string[]) => runQuery({
  collectionId: ids.items, select: names.map(key => ({ key, field: { fieldId: ids[key] } })),
}, { pool })
const eur = (amount: string) => ({ amount, currency: 'EUR' })
const foreign = { amount: '100.005', currency: 'CHF' }

it('вложенные узлы, точность, пустота, ноль, валюта и единственный расчёт общей части', async () => {
  const part = round(binary('divide', binary('add', cell('$base'), value(eur('0.009'))), cell('$divisor')), 2)
  const { refs } = await applyPlan([
    ...schema('Точность'), field('base', 'money'), field('divisor'), field('n'),
    formula('rounded', part), formula('fallback', first(part, value(eur('5.07')))),
    formula('measure', first(cell('$n'), value('2.50'))),
    formula('offset', binary('subtract', cell('$measure'), value('1.01'))),
    { op: 'createRecord', collectionId: '$items', ref: 'full', values: { $base: eur('123456789012345678901.996'), $divisor: '1', $n: '0' } },
    { op: 'createRecord', collectionId: '$items', ref: 'empty', values: {} },
    { op: 'createRecord', collectionId: '$items', ref: 'zero', values: { $base: eur('25'), $divisor: '0' } },
    { op: 'createRecord', collectionId: '$items', ref: 'mixed', values: { $base: foreign, $divisor: '2' } },
  ], context())
  const query = vi.spyOn(Client.prototype, 'query')
  try {
    const { rows } = await read(refs, 'fallback', 'rounded', 'measure', 'offset')
    const at = (ref: string) => rows.find(row => row.id === refs[ref])
    const exact = eur('123456789012345678902.01')
    expect(at('full')).toMatchObject({ rounded: exact, fallback: exact, measure: '0', offset: '-1.01' })
    expect(at('empty')).toMatchObject({ rounded: null, fallback: eur('5.07'), offset: '1.49' })
    for (const [id, error] of [['zero', 'DIVISION_BY_ZERO'], ['mixed', 'MIXED_CURRENCIES']] as const) {
      expect(at(id)).toMatchObject({ rounded: { error }, fallback: { error } })
    }
    const sqls = query.mock.calls.map(([statement]: [string | QueryConfig, ...unknown[]]) =>
      typeof statement === 'string' ? statement : statement.text)
    expect(sqls.filter(s => s.includes('jsonb_to_recordset'))).toHaveLength(4)
  }
  finally { query.mockRestore() }
})

it('проверяет все ветви и границы глубины и числа узлов до исполнения плана', async () => {
  const { refs } = await applyPlan([...schema('Границы'), field('text', 'text'), field('x', 'integer', 'м')], context())
  const create = (tree: unknown) => applyPlan([formula(randomUUID().replace(/^./, 'f'), tree, refs.items)], context())
  let deep: unknown = value('1')
  for (let i = 0; i < 5; i++) deep = round(deep, 0)
  await create(deep)
  await create(first(...Array.from({ length: 29 }, () => value(1))))
  const bad = [
    round(deep, 0), first(...Array.from({ length: 30 }, () => value(1))),
    first(value(1)), round(value(1), -1), round(value(1), 13),
    first(value('0'), cell(refs.text!)), first(value('0'), cell(refs.x!)),
    first(cell(refs.x!), value(eur('1'))), { op: 'previous' },
    value('0); SELECT 1'), { op: 'field', fieldId: refs.x, extra: true },
    { op: 'power', left: value(2), right: value(3) },
  ]
  for (const item of bad) await expect(create(item)).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(create(binary('subtract', value(eur('1')), value(foreign)))).rejects.toMatchObject({ code: 'MIXED_CURRENCIES' })
  expect((await describeCatalog({ pool })).fields.filter(f => f.collectionId === refs.items && f.computed)).toHaveLength(2)
})

async function linked(name: string) {
  const { refs } = await applyPlan([
    ...schema(name), field('x'), field('y'),
    { op: 'createCollection', sectionId: '$section', name: 'Дополнения', ref: 'other' },
    { op: 'addField', collectionId: '$other', name: 'Связь', type: 'link', targetCollectionId: '$items', ref: 'link' },
    { op: 'addField', collectionId: '$other', name: 'Длина', type: 'decimal', ref: 'length' },
    formula('far', binary('multiply', cell('$x', '$link'), value('2')), '$other'),
    formula('constant', first(cell('$length'), value('7')), '$other'),
    formula('back', first(cell('$far', '$link'), value('0'))),
    formula('direct', cell('$constant', '$link')),
  ], context())
  return refs
}

it('связывает таблицы в обе стороны без ложного цикла и не подставляет случайную строку при неоднозначности', async () => {
  const refs = await linked('Контуры')
  const { refs: rows } = await applyPlan([
    { op: 'createRecord', collectionId: refs.items, ref: 'a', values: { [refs.x!]: '5.10' } },
    { op: 'createRecord', collectionId: refs.items, ref: 'b', values: {} },
    { op: 'createRecord', collectionId: refs.other, ref: 'c', values: { [refs.link!]: '$a' } },
  ], context())
  const before = await read(refs, 'back', 'direct')
  expect(before.rows).toEqual(expect.arrayContaining([
    { id: rows.a, version: 1, back: '10.2', direct: '7' },
    { id: rows.b, version: 1, back: '0', direct: null },
  ]))
  const extra = await applyPlan([{
    op: 'createRecord', collectionId: refs.other, values: { [refs.link!]: rows.a, [refs.length!]: '88' },
  }], context())
  const current = await read(refs, 'back', 'direct')
  expect(current.rows).toHaveLength(2)
  const bad = current.rows.find(row => row.id === rows.a)!
  const multiple = { error: 'MULTIPLE_RECORDS' }
  expect(bad).toMatchObject({ back: multiple, direct: multiple })
  expect(formatCell(bad.back, { type: 'decimal' })).toBe('Несколько связанных записей')
  await undoGroup(extra.groupId, context())
  expect(await read(refs, 'back', 'direct')).toEqual(before)
  for (const fieldId of [refs.link, refs.length, refs.far]) {
    await expect(applyPlan([{ op: 'archiveField', fieldId }], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  }
  await expect(applyPlan([{ op: 'archiveCollection', collectionId: refs.other }], context()))
    .rejects.toMatchObject({ code: 'DEPENDENCY' })
  await expect(applyPlan([{ op: 'setFormula', fieldId: refs.x, formula: cell(refs.far!, refs.link) }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/Цикл/) })
  await expect(applyPlan([{ op: 'setFormula', fieldId: refs.back, formula: first(value('1'), cell(refs.back!)) }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/Цикл/) })
  expect(await read(refs, 'back', 'direct')).toEqual(before)
})

it('не раскрывает другую область через обратную ссылку, скрытый операнд и запасную ветвь на Главной и в разделе', async () => {
  const ids = await linked('Границы доступа')
  const { refs } = await applyPlan([
    ...schema('Соседняя область'), field('value'),
    { op: 'addField', collectionId: '$items', name: 'Внешняя связь', type: 'link', targetCollectionId: ids.items, ref: 'foreign' },
  ], context())
  for (const sectionId of [ids.section!, null]) {
    const [chat] = await db(pool).insert(chats).values({ sectionId, title: 'Пробный вопрос' }).returning()
    const ctx = { ...context(), scope: { chatId: chat!.id, sectionId } }
    for (const operand of [cell(refs.value!, refs.foreign), cell(ids.x!, refs.foreign), cell(refs.value!)]) {
      await expect(applyPlan([{ op: 'setFormula', fieldId: ids.back, formula: first(value('1'), round(operand, 2)) }], ctx))
        .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    }
  }
})

it('меняет вводимый столбец на месте, возвращает сверку при повторе и отменяет с сохранением ручных значений и виджета', async () => {
  const { refs } = await applyPlan([
    ...schema('Пересмотр'), field('source'), field('number'), field('caption', 'text'),
    { op: 'setTitleField', collectionId: '$items', fieldId: '$caption' },
    { op: 'createRecord', collectionId: '$items', ref: 'record', values: { $source: '7.00', $number: '19.500', $caption: 'Проба' } },
  ], context())
  const { refs: widgets } = await changeWidgets([{
    op: 'create', sectionId: refs.section, title: 'Сверка',
    bindings: { value: { kind: 'record', collectionId: refs.items, recordId: refs.record, fieldId: refs.number } },
    root: { id: 'value', kind: 'value', slot: 'value' },
  }], context())
  const view = async () => (await readOverview({ pool, sectionId: refs.section })).items.find(w => w.id === widgets.widget)?.data.value?.rows[0]?.value
  const command = { op: 'setFormula', fieldId: refs.number, expectedVersion: 1, formula: binary('multiply', cell(refs.source!), value('2')) }
  const ctx = context()
  const changed = await applyPlan([command], ctx)
  const report = { fieldId: refs.number, name: 'number', created: false, rows: [
    { id: refs.record, label: 'Проба', before: '19.500', after: '14', changed: true },
  ] }
  expect(changed.formulaChanges).toEqual([report])
  const [change] = await db(pool).select().from(journal).where(eq(journal.groupId, changed.groupId))
  expect(change?.after).toMatchObject({ formulaChange: report, id: refs.number, version: 2 })
  expect(await view()).toBe('14')
  await expect(applyPlan([command], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(applyPlan([{ op: 'updateRecord', collectionId: refs.items, recordId: refs.record, values: { [refs.number!]: '1' } }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  const other = await applyPlan([{ ...command, expectedVersion: 2, formula: value('014.00') }], context())
  expect(other.formulaChanges?.[0]?.rows[0]?.changed).toBe(false)
  expect(await applyPlan([command], ctx)).toEqual(changed)
  await expect(undoGroup(changed.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await undoGroup(other.groupId, context())
  expect(await view()).toBe('14')
  const { refs: raw } = await applyPlan([{
    op: 'addField', type: 'decimal', collectionId: refs.items, name: 'Контроль', ref: 'raw',
  }, { op: 'updateRecord', collectionId: refs.items, recordId: refs.record, values: { $raw: '8.0' } }], context())
  const converted = await applyPlan([{ ...command, fieldId: raw.raw }], context())
  expect((await read({ ...refs, ...raw }, 'raw')).rows[0]?.raw).toBe('14')
  await undoGroup(converted.groupId, context())
  expect((await read({ ...refs, ...raw }, 'raw')).rows[0]?.raw).toBe('8.0')
})

it('отклоняет замену роли события или операнда свода и откатывает соседние действия', async () => {
  const ids = await linked('Зависимости')
  await applyPlan([
    { op: 'addField', collectionId: ids.items, name: 'Дата', type: 'date', ref: 'day' },
    { op: 'setEvent', collectionId: ids.items, event: { dateFieldId: '$day', valueFieldId: ids.x } },
    { op: 'addComputedField', collectionId: ids.items, name: 'Длина', computed: {
      fieldId: ids.length, sourceCollectionId: ids.other, linkFieldId: ids.link, aggregate: 'max',
    } },
  ], context())
  const before = await describeCatalog({ pool })
  for (const id of [ids.x, ids.length]) {
    await expect(applyPlan([formula('rollback', value('1'), ids.items),
      { op: 'setFormula', fieldId: id, formula: value('2') }], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  }
  expect(await describeCatalog({ pool })).toEqual(before)
})

it('сравнивает новый расчёт со значением до первой замены в плане', async () => {
  const { refs } = await applyPlan([
    ...schema('Общие входы'), field('raw'),
    formula('first', binary('add', cell('$raw'), value('1'))),
    formula('second', binary('multiply', cell('$first'), value('2'))),
    { op: 'createRecord', collectionId: '$items', values: { $raw: '4' } },
  ], context())
  const change = await applyPlan([
    { op: 'setFormula', fieldId: refs.first, formula: value('10') },
    { op: 'setFormula', fieldId: refs.second, formula: cell(refs.first!) },
  ], context())
  expect(change.formulaChanges).toMatchObject([
    { fieldId: refs.first, rows: [{ before: '5', after: '10', changed: true }] },
    { fieldId: refs.second, rows: [{ before: '10', after: '10', changed: false }] },
  ])
  await undoGroup(change.groupId, context())
  expect((await read(refs, 'first', 'second')).rows).toMatchObject([{ first: '5', second: '10' }])
})

it('дробный результат после правки входа не закрывает доступ ко всей таблице с целочисленной формулой', async () => {
  const { refs } = await applyPlan([
    ...schema('Целые числа'), field('n', 'integer'), field('half', 'integer'),
    { op: 'createRecord', collectionId: '$items', ref: 'a', values: { $n: 6, $half: 3 } },
    { op: 'createRecord', collectionId: '$items', ref: 'b', values: { $n: 4, $half: 2 } },
  ], context())
  const { refs: added } = await applyPlan([
    { op: 'setFormula', fieldId: refs.half, formula: binary('divide', cell(refs.n!), value('2')) },
    formula('checked', first(cell(refs.half!), value(0)), refs.items),
  ], context())
  await applyPlan([{ op: 'updateRecord', collectionId: refs.items, recordId: refs.a, values: { [refs.n!]: 5 } }], context())
  const { rows } = await read({ ...refs, ...added }, 'half', 'checked')
  const error = { error: 'INVALID_INTEGER' }
  expect(rows.find(row => row.id === refs.a)).toMatchObject({ half: error, checked: error })
  expect(rows.find(row => row.id === refs.b)).toMatchObject({ half: 2, checked: 2 })
})

it('оставляет грамматику в справке по требованию и проверяет переданный через инструмент план', async () => {
  const ctx = { ...context(), now: new Date(), scope: { chatId: randomUUID(), sectionId: null } }
  const guide = await callTool({ name: 'readRecipe', id: 'how', arguments: '{"mechanics":"formula"}' }, ctx)
  expect(guide).toMatchObject({ changed: false, result: { guide: expect.stringContaining('previous') } })
  expect(JSON.stringify(specs)).not.toContain('firstOf')
  const commands = [{ op: 'setFormula', fieldId: randomUUID(), formula: { op: 'run', expression: '1 + 1' } }]
  await expect(callTool({ name: 'applyPlan', id: 'cmd', arguments: JSON.stringify({ commands }) }, ctx))
    .rejects.toMatchObject({ code: 'VALIDATION' })
})

it('выбирает страницу из 5000 строк с обратной связью за один запрос данных', async () => {
  const refs = await linked('Большая таблица')
  await db(pool).execute(sql`
    with base as (
      insert into ${table(refs.items!)} (${column(refs.x!)}) select n from generate_series(1,5000) as n returning id
    )
    insert into ${table(refs.other!)} (${column(refs.link!)}) select id from base`)
  const run = () => read(refs, 'x', 'back', 'direct')
  const query = vi.spyOn(Client.prototype, 'query')
  try {
    const rows = (await run()).rows
    expect(rows).toHaveLength(100)
    expect(rows.every(row => Number(row.x) * 2 === Number(row.back) && row.direct === '7')).toBe(true)
    const sqls = query.mock.calls.map(([statement]: [string | QueryConfig, ...unknown[]]) =>
      typeof statement === 'string' ? statement : statement.text)
    expect(sqls.filter(s => s.includes('source_rows AS'))).toHaveLength(1)
    expect(sqls.filter(s => s.includes('jsonb_to_recordset'))).toHaveLength(1)
  }
  finally { query.mockRestore() }
  const samples: number[] = []
  for (let i = 0; i < 5; i++) {
    const start = performance.now()
    await run()
    samples.push(performance.now() - start)
  }
  console.info('Страница 100 из 5000, мс', samples.map(n => n.toFixed(1)))
  expect(samples.toSorted((a, b) => a - b)[2]).toBeLessThan(100)
})
