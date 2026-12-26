import { randomUUID } from 'node:crypto'
import { Client, type QueryConfig } from 'pg'
import { beforeAll, expect, it, vi } from 'vitest'
import { applyPlan, describeCatalog, runQuery, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест вычисляемых полей' })
let ids: Record<string, string>

beforeAll(async () => {
  const computed = (ref: string, name: string, aggregate: string, fieldId?: string) => ({
    op: 'addComputedField', collectionId: '$programs', ref, name,
    computed: {
      sourceCollectionId: '$attempts', linkFieldId: '$program', aggregate, fieldId,
      filters: [{ field: { fieldId: '$kind' }, op: 'in', value: ['$working'] }],
    },
  })
  const attempt = (program: string | null, score: number | null, kind = '$working') => ({
    op: 'createRecord', collectionId: '$attempts', values: { $program: program, $score: score, $kind: kind },
  })

  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Тренировки', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Программы', ref: 'programs' },
    { op: 'createCollection', sectionId: '$section', name: 'Подходы', ref: 'attempts' },
    { op: 'createCollection', sectionId: '$section', name: 'Упражнения', ref: 'exercises' },
    { op: 'addField', collectionId: '$programs', type: 'text', name: 'Название', ref: 'title' },
    {
      op: 'addField', collectionId: '$attempts', type: 'link', targetCollectionId: '$programs',
      name: 'Программа', ref: 'program',
    },
    {
      op: 'addField', collectionId: '$attempts', type: 'link', targetCollectionId: '$exercises',
      name: 'Упражнение', ref: 'exercise',
    },
    {
      op: 'addField', collectionId: '$attempts', type: 'integer', name: 'Повторы', ref: 'score',
      unit: 'повт.', aggregates: ['avg', 'min', 'max', 'count'],
    },
    { op: 'addField', collectionId: '$attempts', type: 'choice', name: 'Вид подхода', ref: 'kind' },
    { op: 'addOption', fieldId: '$kind', name: 'Рабочий', ref: 'working' },
    { op: 'addOption', fieldId: '$kind', name: 'Разминка', ref: 'warmup' },
    { op: 'addField', collectionId: '$exercises', type: 'integer', name: 'Номер', ref: 'number' },
    { op: 'createRecord', collectionId: '$programs', values: { $title: 'A' }, ref: 'a' },
    { op: 'createRecord', collectionId: '$programs', values: { $title: 'B' }, ref: 'b' },
    { op: 'createRecord', collectionId: '$programs', values: { $title: 'C' }, ref: 'c' },
    { op: 'createRecord', collectionId: '$programs', values: { $title: 'D' }, ref: 'empty' },
    attempt('$a', 4),
    attempt('$a', 9),
    attempt('$a', null),
    attempt('$a', 32, '$warmup'),
    attempt('$b', 11),
    attempt('$c', 13),
    attempt(null, 99),
    computed('all', 'Рабочие подходы', 'count'),
    computed('scored', 'Подходы с повторами', 'count', '$score'),
    computed('average', 'Среднее число повторов', 'avg', '$score'),
    computed('minimum', 'Меньше всего повторов', 'min', '$score'),
    computed('maximum', 'Больше всего повторов', 'max', '$score'),
  ], context())
  ids = refs
})

const select = (...keys: string[]) => keys.map(key => ({ key, field: { fieldId: ids[key] } }))
const read = (...keys: string[]) => runQuery({
  collectionId: ids.programs,
  select: select('title', ...keys),
  orderBy: [{ key: 'title', direction: 'asc' }],
}, { pool })

it('показывает агрегаты тренировок с единицей, фильтром и независимыми итогами по программам', async () => {
  const { columns, rows } = await read('all', 'scored', 'average', 'minimum', 'maximum')
  expect(columns).toMatchObject([
    { key: 'title', type: 'text' },
    { key: 'all', type: 'decimal' },
    { key: 'scored', type: 'decimal' },
    { key: 'average', type: 'decimal', unit: 'повт.' },
    { key: 'minimum', type: 'integer', unit: 'повт.' },
    { key: 'maximum', type: 'integer', unit: 'повт.' },
  ])
  expect(rows).toEqual([
    {
      id: ids.a, version: 1, title: 'A', all: '3', scored: '2',
      average: expect.stringMatching(/^6\.50*$/), minimum: 4, maximum: 9,
    },
    {
      id: ids.b, version: 1, title: 'B', all: '1', scored: '1',
      average: expect.stringMatching(/^11(?:\.0+)?$/), minimum: 11, maximum: 11,
    },
    {
      id: ids.c, version: 1, title: 'C', all: '1', scored: '1',
      average: expect.stringMatching(/^13(?:\.0+)?$/), minimum: 13, maximum: 13,
    },
    { id: ids.empty, version: 1, title: 'D', all: '0', scored: '0', average: null, minimum: null, maximum: null },
  ])

  const { fields } = await describeCatalog({ pool })
  expect(fields.find(field => field.id === ids.score)).toMatchObject({ computed: null })
  expect(fields.find(field => field.id === ids.average)).toMatchObject({
    type: 'decimal',
    unit: 'повт.',
    computed: {
      sourceCollectionId: ids.attempts,
      linkFieldId: ids.program,
      aggregate: 'avg',
      fieldId: ids.score,
      filters: [{ field: { fieldId: ids.kind }, op: 'in', value: [ids.working] }],
    },
  })
})

it('выполняет по одной агрегирующей SQL-команде на столбец для всей страницы', async () => {
  const query = vi.spyOn(Client.prototype, 'query')
  try {
    await read('all')
    const oneColumn = query.mock.calls.length
    query.mockClear()
    const { rows } = await runQuery({
      collectionId: ids.programs,
      select: select('title', 'all', 'average'),
      orderBy: [{ key: 'title', direction: 'asc' }],
      offset: 1, limit: 2,
    }, { pool })
    expect(rows).toEqual([
      { id: ids.b, version: 1, title: 'B', all: '1', average: expect.stringMatching(/^11(?:\.0+)?$/) },
      { id: ids.c, version: 1, title: 'C', all: '1', average: expect.stringMatching(/^13(?:\.0+)?$/) },
    ])

    const sourceTable = 't_' + ids.attempts!.replaceAll('-', '')
    const sourceQueries = query.mock.calls
      .map(([statement]: [string | QueryConfig, ...unknown[]]) =>
        typeof statement === 'string' ? statement : statement.text)
      .filter(statement => statement.includes(sourceTable))
    expect(sourceQueries.filter(statement => /\bcount\s*\(/i.test(statement))).toHaveLength(1)
    expect(sourceQueries.filter(statement => /\bavg\s*\(/i.test(statement))).toHaveLength(1)
    expect(query.mock.calls).toHaveLength(oneColumn + 1)
  }
  finally {
    query.mockRestore()
  }
})

it('выбирает расчёт через ссылку под двумя именами один раз и сохраняет пустые ссылки', async () => {
  const { refs } = await applyPlan([{
    op: 'addComputedField', collectionId: ids.programs, name: 'Подходы программы A', ref: 'aOnly',
    computed: {
      sourceCollectionId: ids.attempts, linkFieldId: ids.program, aggregate: 'count',
      filters: [{ field: { via: ids.program, fieldId: ids.title }, op: 'eq', value: 'A' }],
    },
  }], context())
  const field = { via: ids.program, fieldId: refs.aOnly }
  const query = vi.spyOn(Client.prototype, 'query')
  try {
    const { rows } = await runQuery({
      collectionId: ids.attempts,
      select: [{ key: 'total', field }, { key: 'copy', field }],
    }, { pool })
    expect(rows.filter(row => row.total === '4' && row.copy === '4')).toHaveLength(4)
    expect(rows.filter(row => row.total === '0' && row.copy === '0')).toHaveLength(2)
    expect(rows.filter(row => row.total === null && row.copy === null)).toHaveLength(1)
    const aggregates = query.mock.calls.filter(([statement]: [string | QueryConfig, ...unknown[]]) =>
      /\bcount\s*\(/i.test(typeof statement === 'string' ? statement : statement.text))
    expect(aggregates).toHaveLength(1)
  }
  finally {
    query.mockRestore()
  }
  await expect(applyPlan([{ op: 'archiveField', fieldId: ids.title }], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
})

it('отклоняет чужие поля, ссылки с другой целью и недопустимые агрегаты', async () => {
  const command = {
    op: 'addComputedField', collectionId: ids.programs, name: 'Неверный показатель',
    computed: { sourceCollectionId: ids.attempts, linkFieldId: ids.program, aggregate: 'avg', fieldId: ids.score },
  }
  for (const patch of [
    { sourceCollectionId: ids.exercises },
    { linkFieldId: ids.exercise },
    { linkFieldId: ids.score },
    { fieldId: ids.number },
  ]) {
    await expect(applyPlan([{ ...command, computed: { ...command.computed, ...patch } }], context()))
      .rejects.toHaveProperty('code', expect.stringMatching(/^(VALIDATION|NOT_FOUND)$/))
  }
  await expect(applyPlan([{ ...command, computed: { ...command.computed, fieldId: undefined } }], context()))
    .rejects.toHaveProperty('code', expect.stringMatching(/^(VALIDATION|INVALID_AGGREGATE)$/))
  await expect(applyPlan([{ ...command, computed: { ...command.computed, aggregate: 'sum' } }], context()))
    .rejects.toMatchObject({ code: 'INVALID_AGGREGATE' })
})

it('запрещает ввод, назначение заголовка, сортировку, фильтр, группировку и повторный агрегат', async () => {
  const collectionId = ids.programs
  const field = { fieldId: ids.all }
  const values = { [ids.all!]: '99' }
  for (const command of [
    { op: 'createRecord', collectionId, values },
    { op: 'updateRecord', collectionId, recordId: ids.a, values },
    { op: 'setTitleField', collectionId, fieldId: ids.all },
  ]) {
    await expect(applyPlan([command], context()))
      .rejects.toHaveProperty('code', expect.stringMatching(/^(VALIDATION|INVALID_AGGREGATE)$/))
  }
  for (const part of [
    { select: [{ key: 'value', field }], orderBy: [{ key: 'value', direction: 'asc' }] },
    { filters: [{ field, op: 'eq', value: '3' }] },
    { groupBy: [{ key: 'value', field }] },
    { aggregates: [{ key: 'value', op: 'count', field }] },
  ]) {
    await expect(runQuery({ collectionId, ...part }, { pool }))
      .rejects.toHaveProperty('code', expect.stringMatching(/^(VALIDATION|INVALID_AGGREGATE)$/))
  }
  expect((await read('all')).rows).toMatchObject([{ all: '3' }, { all: '1' }, { all: '1' }, { all: '0' }])
})

it('отменяет создание, сохраняет вычисление при переименовании и проверяет версии', async () => {
  const command = {
    op: 'addComputedField', collectionId: ids.programs, ref: 'total', name: 'Все подходы',
    computed: { sourceCollectionId: ids.attempts, linkFieldId: ids.program, aggregate: 'count' },
  }
  const readTotal = (fieldId: string | undefined) => runQuery({
    collectionId: ids.programs, select: [{ key: 'total', field: { fieldId } }],
  }, { pool })
  const first = await applyPlan([command], context())
  const expectedRows = (await readTotal(first.refs.total)).rows
  expect(expectedRows.find(row => row.id === ids.a)?.total).toBe('4')

  const undone = await undoGroup(first.groupId, context())
  await expect(readTotal(first.refs.total)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  const second = await applyPlan([command], context())
  const fieldId = second.refs.total
  expect(fieldId).not.toBe(first.refs.total)
  const rename = { op: 'renameField', fieldId, name: 'Число подходов' }
  await expect(applyPlan([rename], { ...context(), expectedSchemaVersion: undone.schemaVersion }))
    .rejects.toMatchObject({ code: 'CONFLICT' })
  await applyPlan([rename], { ...context(), expectedSchemaVersion: second.schemaVersion })
  await expect(undoGroup(second.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })

  const { fields } = await describeCatalog({ pool })
  expect(fields.find(field => field.id === first.refs.total)).toBeUndefined()
  expect(fields.find(field => field.id === fieldId)).toMatchObject({
    name: rename.name, version: 2, computed: command.computed,
  })
  expect((await readTotal(fieldId)).rows).toEqual(expectedRows)
})
