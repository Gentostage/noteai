import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats, files, journal } from '../server/db/schema'
import { applyPlan, changeRecords, readRecordSelection, runQuery, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Ручная правка' })

async function fixture(name: string) {
  const attachments = ['Пример.pdf', 'Размеры.txt'].map((suffix) => ({
    id: randomUUID(), name: name + ' ' + suffix, type: 'application/octet-stream',
    clientId: randomUUID(), size: 2, sha256: '0'.repeat(64),
  }))
  const fileIds = attachments.map(file => file.id)
  await db(pool).insert(files).values(attachments)
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 's' },
    { op: 'createSection', name: name + ' в другом разделе', ref: 'other' },
    { op: 'createCollection', name: 'Образцы', sectionId: '$s', ref: 'c' },
    { op: 'addField', collectionId: '$c', type: 'text', name: 'Название', ref: 'title' },
    { op: 'createCollection', name: 'Результаты', sectionId: '$s', ref: 'parts' },
    { op: 'addField', collectionId: '$parts', type: 'link', targetCollectionId: '$c', name: 'Образец', ref: 'link' },
    { op: 'setInside', fieldId: '$link', inside: {} },
    { op: 'createRecord', collectionId: '$c', values: { $title: 'Альбом' }, ref: 'a', fileIds },
    { op: 'createRecord', collectionId: '$c', values: { $title: 'Лист' }, ref: 'b' },
    { op: 'createRecord', collectionId: '$parts', values: { $link: '$a' }, ref: 'row', fileIds: fileIds.toReversed() },
  ], context())
  const collectionId = refs.c!
  const recordId = refs.a!
  const query = { collectionId, select: [{ key: 'name', field: { fieldId: refs.title } }] }
  const names = attachments.map(file => file.name)
  const edit = { op: 'updateRecord', collectionId, recordId, values: {}, expectedVersion: 1 }
  return { refs, collectionId, recordId, query, edit, fileIds, names }
}

it('видимость для чата ограничена именами в своём разделе, без файлов ответ сохраняет прежний состав', async () => {
  const { refs, collectionId, recordId, query, edit, names, fileIds } = await fixture('Права')
  const [a, b] = await db(pool).insert(chats).values([refs.s, refs.other].map(sectionId => ({ sectionId, title: 'Проверка' }))).returning()
  const scope = { chatId: a!.id, sectionId: a!.sectionId }
  const other = { chatId: b!.id, sectionId: b!.sectionId }
  const data = await runQuery(query, { pool, scope })
  expect(data.fileNames).toEqual({ [recordId]: names })
  expect(data).not.toHaveProperty('files')
  expect(JSON.stringify(data)).not.toContain(fileIds[0]!)
  const empty = { ...query, recordIds: [refs.b] }
  expect(await runQuery(empty, { pool, scope })).toStrictEqual(await runQuery(empty, { pool }))
  expect(await runQuery({ collectionId, aggregates: [{ op: 'count', key: 'n' }] }, { pool, scope })).not.toHaveProperty('fileNames')
  await expect(runQuery(query, { pool, scope: other })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(runQuery({ ...query, includeFiles: true }, { pool, scope })).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(applyPlan([{ ...edit, fileIds: [] }], { ...context(), scope })).rejects.toMatchObject({ code: 'VALIDATION' })
  const batch = { collectionId, records: [{ id: recordId, expectedVersion: 1 }], op: 'update', fieldId: refs.title, value: 'Смена' }
  const request = context()
  await changeRecords(batch, request)
  await expect(changeRecords(batch, { ...request, scope: other })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  expect((await runQuery(query, { pool, scope })).fileNames).toEqual(data.fileNames)
})

it('сверяет список вложений, отменяет его в исходном порядке и возвращает файлы записей и строк после массового удаления', async () => {
  const { refs, collectionId, recordId, query, edit, fileIds } = await fixture('Отмена')
  const read = async (id: string, collectionId = query.collectionId) =>
    (await runQuery({ collectionId, includeFiles: true }, { pool })).files?.[id]?.map(file => file.id)
  for (const invalid of [[fileIds[0], fileIds[0]!.toUpperCase()], Array.from({ length: 21 }, () => randomUUID())]) {
    await expect(applyPlan([{ ...edit, fileIds: invalid }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  }
  await expect(applyPlan([{ ...edit, fileIds: [], expectedVersion: undefined }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(applyPlan([{ ...edit, fileIds: [randomUUID()] }], context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  const request = context()
  const remove = [{ ...edit, fileIds: [] }]
  const result = await applyPlan(remove, request)
  expect(await applyPlan(remove, request)).toEqual(result)
  expect(await read(recordId)).toBeUndefined()
  await expect(applyPlan(remove, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  const [step] = await db(pool).select().from(journal).where(eq(journal.groupId, result.groupId))
  expect(step?.before).toMatchObject({ fileIds })
  expect(step?.after).not.toHaveProperty('fileIds')
  await undoGroup(result.groupId, context())
  expect(await read(recordId)).toEqual(fileIds)
  const selected = await readRecordSelection({ collectionId, recordIds: [recordId, refs.b] }, { pool })
  expect(selected.total).toBe(1)
  const deletion = await changeRecords({
    op: 'delete', collectionId, revision: selected.revision,
    records: selected.records.map(({ id, version }) => ({ id, expectedVersion: version })),
  }, context())
  expect(await read(recordId)).toBeUndefined()
  expect(await read(refs.row!, refs.parts!)).toBeUndefined()
  await undoGroup(deletion.groupId, context())
  expect(await read(recordId)).toEqual(fileIds)
  expect(await read(refs.row!, refs.parts!)).toEqual(fileIds.toReversed())
})
