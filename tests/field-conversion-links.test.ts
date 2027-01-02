import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { collections } from '../server/db/schema'
import { applyPlan, describeCatalog, runQuery, undoGroup } from '../server/engine'
import { previewFieldConversion } from '../server/engine/field-conversion/preview'
import { searchFormulaRecords } from '../server/engine/formula-records'
import { column, table } from '../server/engine/names'
import type { Plan } from '../shared/commands'
import type { FieldConversionPreview, FieldConversionRequest } from '../shared/field-conversion'
import type { TableColumn } from '../shared/table-columns'
import { useTestDatabase } from './database'
import { capture, privateStore, replace } from './restore-fixture'
import { withTemporaryDatabase } from './temp-db'

const pool = useTestDatabase()
privateStore()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест смены вида связи' })

async function fixture(name: string, records: Plan) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Образцы', ref: 'source' },
    { op: 'addField', collectionId: '$source', name: 'Образец', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$source', fieldId: '$title' },
    { op: 'addField', collectionId: '$source', name: 'Материал', type: 'text', ref: 'field' },
    ...records,
  ], context())
  return refs
}

const directory: Plan = [
  { op: 'createCollection', sectionId: '$section', name: 'Справочник материалов', ref: 'target' },
  { op: 'addField', collectionId: '$target', name: 'Наименование', type: 'text', ref: 'name' },
  { op: 'setTitleField', collectionId: '$target', fieldId: '$name' },
]

function command(request: FieldConversionRequest, { revision, expectedVersion }: FieldConversionPreview) {
  return { op: 'convertField', ...request, revision, expectedVersion } as const
}

async function values(collectionId: string, fieldId: string, database = pool) {
  const { rows } = await runQuery({ collectionId, select: [{ key: 'cell', field: { fieldId } }] }, { pool: database })
  return Object.fromEntries(rows.map(row => [String(row.id), row.cell]))
}

function storageName(prefix: string, id: string) {
  return `${prefix}_${id.replaceAll('-', '')}`
}

async function storage(collectionId: string) {
  const { rows } = await pool.query<{ column_name: string, data_type: string }>(
    'select column_name, data_type from information_schema.columns where table_schema = $1 and table_name = $2',
    ['data', storageName('t', collectionId)],
  )
  return Object.fromEntries(rows.map(({ column_name, data_type }) => [column_name, data_type]))
}

it('создаёт таблицу с названием поля, связывает одинаковые имена и отменяет группу целиком', async () => {
  const { section, source, field, first, second, third } = await fixture('Новый справочник', [
    { op: 'createRecord', collectionId: '$source', ref: 'first', values: { $title: 'Первый', $field: 'Медь' } },
    { op: 'createRecord', collectionId: '$source', ref: 'second', values: { $title: 'Второй', $field: '  мЕДЬ ' } },
    { op: 'createRecord', collectionId: '$source', ref: 'third', values: { $title: 'Третий', $field: 'Стекло' } },
  ])
  const request = { sectionId: section!, collectionId: source!, fieldId: field!, type: 'link', targetCollectionId: null } as const
  const original = { [first!]: 'Медь', [second!]: '  мЕДЬ ', [third!]: 'Стекло' }
  const before = await storage(source!)
  const preview = await previewFieldConversion(request, { pool })
  expect(preview).toMatchObject({ converted: 3, failed: [], created: ['Медь', 'Стекло'] })
  expect(preview.reason).toBeUndefined()
  expect(await values(source!, field!)).toEqual(original)
  expect((await describeCatalog({ pool })).collections.some(row => row.sectionId === section && row.name === 'Материал')).toBe(false)

  const input = command(request, preview)
  const retry = context()
  const result = await applyPlan([input], retry)
  expect(await applyPlan([input], retry)).toEqual(result)
  const catalog = await describeCatalog({ pool })
  const directories = catalog.collections.filter(row => row.sectionId === section && row.name === 'Материал')
  expect(directories).toHaveLength(1)
  const target = directories[0]!
  expect(catalog.fields.find(row => row.id === field)).toMatchObject({ type: 'link', targetCollectionId: target.id })
  expect(catalog.fields.find(row => row.id === target.titleFieldId)).toMatchObject({ collectionId: target.id, type: 'text' })
  const names = await values(target.id, target.titleFieldId!)
  expect(Object.values(names).sort()).toEqual(['Медь', 'Стекло'])
  const idFor = (name: string) => Object.keys(names).find(id => names[id] === name)
  const links = {
    [first!]: { id: idFor('Медь'), label: 'Медь' },
    [second!]: { id: idFor('Медь'), label: 'Медь' },
    [third!]: { id: idFor('Стекло'), label: 'Стекло' },
  }
  expect(await values(source!, field!)).toEqual(links)
  const physicalField = storageName('f', field!)
  expect(await storage(source!)).toEqual({ ...before, [physicalField]: 'uuid' })
  await expect(db(pool).execute(sql`update ${table(source!)} set ${column(field!)} = ${randomUUID()} where id = ${first!}`))
    .rejects.toMatchObject({ cause: { code: '23503' } })
  const { rows: indexes } = await pool.query<{ indexdef: string }>(
    'select indexdef from pg_indexes where schemaname = $1 and tablename = $2', ['data', storageName('t', source!)],
  )
  expect(indexes.find(row => row.indexdef.includes(`(${physicalField})`))?.indexdef).toMatch(/where\s+\(not deleted\)/i)

  const { bytes } = await capture(pool)
  await withTemporaryDatabase(async (restored) => {
    await replace(restored, bytes)
    expect(await values(target.id, target.titleFieldId!, restored)).toEqual(names)
    expect(await values(source!, field!, restored)).toEqual(links)
  })

  await undoGroup(result.groupId, context())
  const reverted = await describeCatalog({ pool })
  expect(reverted.collections.some(row => row.id === target.id)).toBe(false)
  expect(reverted.fields.find(row => row.id === field)).toMatchObject({ type: 'text', targetCollectionId: null })
  expect(await values(source!, field!)).toEqual(original)
  expect(await storage(source!)).toEqual(before)
  const { rows: former } = await db(pool).execute<{ id: string, deleted: boolean }>(sql`select id, deleted from ${table(target.id)}`)
  expect(former).toHaveLength(2)
  expect(former).toEqual(expect.arrayContaining(Object.keys(names).map(id => ({ id, deleted: true }))))
})

it('сверяет полные имена и меняет только по свежему составу совпадений', async () => {
  const { section, source, field, target, name, first, second, third, bark } = await fixture('Существующий справочник', [
    ...directory,
    { op: 'createRecord', collectionId: '$target', ref: 'bark', values: { $name: 'Кора' } },
    { op: 'createRecord', collectionId: '$target', values: { $name: 'Зола древесная' } },
    { op: 'createRecord', collectionId: '$target', values: { $name: 'Смола' } },
    { op: 'createRecord', collectionId: '$target', values: { $name: ' сМОЛА ' } },
    { op: 'createRecord', collectionId: '$source', ref: 'first', values: { $title: 'Первый', $field: '  коРа ' } },
    { op: 'createRecord', collectionId: '$source', ref: 'second', values: { $title: 'Второй', $field: 'Зола' } },
    { op: 'createRecord', collectionId: '$source', ref: 'third', values: { $title: 'Третий', $field: 'Смола' } },
  ])
  const request = { sectionId: section!, collectionId: source!, fieldId: field!, type: 'link', targetCollectionId: target! } as const
  const preview = await previewFieldConversion(request, { pool })
  expect(preview).toMatchObject({
    converted: 2, created: ['Зола'], failed: [{ id: third, title: 'Третий', value: 'Смола' }],
  })
  const inserted = await applyPlan([{ op: 'createRecord', collectionId: target, values: { [name!]: '  КОРА  ' } }], context())
  const fresh = await previewFieldConversion(request, { pool })
  expect(fresh.revision).not.toBe(preview.revision)
  expect(fresh.failed.map(row => row.id)).toEqual([first, third])
  await expect(applyPlan([command(request, preview)], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await values(source!, field!)).toEqual({ [first!]: '  коРа ', [second!]: 'Зола', [third!]: 'Смола' })

  await undoGroup(inserted.groupId, context())
  const confirmed = await previewFieldConversion(request, { pool })
  await applyPlan([command(request, confirmed)], context())
  const names = await values(target!, name!)
  const added = Object.keys(names).find(id => names[id] === 'Зола')
  expect(added).toBeDefined()
  expect(await values(source!, field!)).toEqual({
    [first!]: { id: bark, label: 'Кора' }, [second!]: { id: added, label: 'Зола' }, [third!]: null,
  })
})

it('требует заранее добавить недостающие записи в справочник с другим обязательным полем', async () => {
  const { section, source, field, target, name, code, first } = await fixture('Обязательные поля справочника', [
    ...directory,
    { op: 'addField', collectionId: '$target', name: 'Маркировка', type: 'text', required: true, ref: 'code' },
    { op: 'createRecord', collectionId: '$source', ref: 'first', values: { $title: 'Первый', $field: 'Кора' } },
  ])
  const request = { sectionId: section!, collectionId: source!, fieldId: field!, type: 'link', targetCollectionId: target! } as const
  const preview = await previewFieldConversion(request, { pool })
  expect(preview.created).toEqual(['Кора'])
  expect(preview.reason).toContain('обязательный столбец «Маркировка»')
  await expect(applyPlan([command(request, preview)], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  expect(await values(target!, name!)).toEqual({})
  expect(await values(source!, field!)).toEqual({ [first!]: 'Кора' })

  const { refs } = await applyPlan([{
    op: 'createRecord', ref: 'destination', collectionId: target, values: { [name!]: 'Кора', [code!]: 'К-1' },
  }], context())
  const fresh = await previewFieldConversion(request, { pool })
  expect(fresh.reason).toBeUndefined()
  expect(fresh.created).toEqual([])
  await applyPlan([command(request, fresh)], context())
  expect(await values(source!, field!)).toEqual({ [first!]: { id: refs.destination, label: 'Кора' } })
})

it('предупреждает об одинаковых названиях и при отмене возвращает разные ID связей', async () => {
  const { section, source, link, first, second, one, two } = await fixture('Связь в текст', [
    ...directory,
    { op: 'createRecord', collectionId: '$target', ref: 'one', values: { $name: 'Кора' } },
    { op: 'createRecord', collectionId: '$target', ref: 'two', values: { $name: 'Кора' } },
    { op: 'addField', collectionId: '$source', name: 'Ссылка на материал', type: 'link', targetCollectionId: '$target', ref: 'link' },
    { op: 'createRecord', collectionId: '$source', ref: 'first', values: { $title: 'Первый', $link: '$one' } },
    { op: 'createRecord', collectionId: '$source', ref: 'second', values: { $title: 'Второй', $link: '$two' } },
  ])
  const request = { sectionId: section!, collectionId: source!, fieldId: link!, type: 'text' } as const
  const original = { [first!]: { id: one, label: 'Кора' }, [second!]: { id: two, label: 'Кора' } }
  expect(await values(source!, link!)).toEqual(original)
  const preview = await previewFieldConversion(request, { pool })
  expect(preview).toMatchObject({
    converted: 2, failed: [], warnings: [expect.stringContaining('одинаковые названия')],
  })
  const result = await applyPlan([command(request, preview)], context())
  expect(await values(source!, link!)).toEqual({ [first!]: 'Кора', [second!]: 'Кора' })
  await undoGroup(result.groupId, context())
  expect(await values(source!, link!)).toEqual(original)
})

it('берёт название по сохранённой межраздельной ссылке при ручном переводе в текст', async () => {
  const { section, source, field, link, first, foreign, item } = await fixture('Межраздельная ссылка', [
    { op: 'createSection', name: 'Чужой справочник', ref: 'other' },
    { op: 'createCollection', sectionId: '$other', name: 'Материалы', ref: 'foreign' },
    { op: 'addField', collectionId: '$foreign', name: 'Пометка', type: 'text', ref: 'note' },
    { op: 'addField', collectionId: '$foreign', name: 'Наименование', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$foreign', fieldId: '$name' },
    { op: 'createRecord', collectionId: '$foreign', ref: 'item', values: { $note: 'Запас', $name: 'Медь' } },
    { op: 'addField', collectionId: '$source', name: 'Ссылка на материал', type: 'link', targetCollectionId: '$foreign', ref: 'link' },
    { op: 'createRecord', collectionId: '$source', ref: 'first', values: { $title: 'Первый', $field: 'Медь', $link: '$item' } },
  ])
  const request = { sectionId: section!, collectionId: source!, fieldId: link!, type: 'text' } as const
  await expect(previewFieldConversion({ ...request, fieldId: field, type: 'link', targetCollectionId: foreign }, { pool }))
    .rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('этого раздела') })
  await expect(searchFormulaRecords({ sectionId: section, collectionId: foreign, term: 'Медь' }, pool))
    .rejects.toMatchObject({ code: 'NOT_FOUND' })

  const preview = await previewFieldConversion(request, { pool })
  expect(preview).toMatchObject({ converted: 1, failed: [] })
  expect(preview.reason).toBeUndefined()
  const result = await applyPlan([command(request, preview)], context())
  expect(await values(source!, link!)).toEqual({ [first!]: 'Медь' })

  await undoGroup(result.groupId, context())
  expect(await values(source!, link!)).toEqual({ [first!]: { id: item, label: 'Медь' } })
})

it('требует настроить название записи даже при совпадении текста с неназначенным столбцом', async () => {
  const { section, source, field, first, target, name, item } = await fixture('Справочник без названия записи', [
    { op: 'createCollection', sectionId: '$section', name: 'Материалы', ref: 'target' },
    { op: 'addField', collectionId: '$target', name: 'Наименование', type: 'text', ref: 'name' },
    { op: 'createRecord', collectionId: '$target', ref: 'item', values: { $name: 'Медь' } },
    { op: 'createRecord', collectionId: '$source', ref: 'first', values: { $title: 'Первый', $field: 'Медь' } },
  ])
  const request = { sectionId: section!, collectionId: source!, fieldId: field!, type: 'link', targetCollectionId: target! } as const
  const preview = await previewFieldConversion(request, { pool })
  expect(preview.reason).toContain('названия записи в таблице «Материалы»')
  await expect(applyPlan([command(request, preview)], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  expect(await values(source!, field!)).toEqual({ [first!]: 'Медь' })

  await applyPlan([{ op: 'setTitleField', collectionId: target, fieldId: name }], context())
  const confirmed = await previewFieldConversion(request, { pool })
  expect(confirmed.reason).toBeUndefined()
  expect(confirmed.created).toEqual([])
  await applyPlan([command(request, confirmed)], context())
  expect(await values(source!, field!)).toEqual({ [first!]: { id: item, label: 'Медь' } })
})

it('выгружает порядок без бывшей входящей ссылки, сохраняя её ширину в исходной базе', async () => {
  const { section, source, target, name, link } = await fixture('Порядок после смены вида', [
    ...directory,
    { op: 'addField', collectionId: '$source', name: 'Строка справочника', type: 'link', targetCollectionId: '$target', ref: 'link' },
    { op: 'setInside', fieldId: '$link', inside: {} },
  ])
  const ownColumn = { fieldId: name!, width: 210 }
  const layout = [ownColumn, { fieldId: link!, width: 140 }]
  const catalog = () => describeCatalog({ pool })
  const targetVersion = (await catalog()).collections.find(table => table.id === target)!.version
  await applyPlan([{ op: 'setColumns', collectionId: target, expectedVersion: targetVersion, columns: layout }], context())
  await applyPlan([{ op: 'setInside', fieldId: link, expectedVersion: 2, inside: null }], context())

  const request = { sectionId: section!, collectionId: source!, fieldId: link!, type: 'text' } as const
  const result = await applyPlan([command(request, await previewFieldConversion(request, { pool }))], context())
  const [stored] = await db(pool).select({ columns: collections.columns }).from(collections).where(eq(collections.id, target!))
  expect(stored?.columns).toEqual(layout)
  expect((await catalog()).collections.find(table => table.id === target)?.columns).toEqual([ownColumn])

  const snapshot = await capture(pool)
  const exported: { id: string, columns: TableColumn[] | null }[] = snapshot.data.collections
  expect(exported.find(table => table.id === target)?.columns).toEqual([ownColumn])
  await withTemporaryDatabase(async (restored) => {
    await replace(restored, snapshot.bytes)
    const catalog = await describeCatalog({ pool: restored })
    expect(catalog.collections.find(table => table.id === target)?.columns).toEqual([ownColumn])
    expect(catalog.fields.find(field => field.id === link)).toMatchObject({ type: 'text', targetCollectionId: null })
  })

  await undoGroup(result.groupId, context())
  const linkVersion = (await catalog()).fields.find(field => field.id === link)!.version
  await applyPlan([{ op: 'setInside', fieldId: link, expectedVersion: linkVersion, inside: {} }], context())
  expect((await catalog()).collections.find(table => table.id === target)?.columns).toEqual(layout)
})
