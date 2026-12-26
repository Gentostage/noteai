import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { applyPlan, runQuery, undoGroup } from '../server/engine'
import { column, table } from '../server/engine/names'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест отмены' })

async function fixture(name: string) {
  const { groupId, refs } = await applyPlan([
    { op: 'createSection', name, ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Занятия', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Повторы', type: 'integer', ref: 'f' },
    { op: 'createRecord', collectionId: '$c', values: { $f: 10 }, ref: 'r' },
    { op: 'createRecord', collectionId: '$c', values: { $f: 20 }, ref: 'other' },
  ], context())
  const collectionId = refs.c!
  const fieldId = refs.f!
  const update = (value: number, recordId = refs.r!) => ({
    op: 'updateRecord', collectionId, recordId, values: { [fieldId]: value },
  })
  const read = async () => (await runQuery({
    collectionId, select: [{ key: 'n', field: { fieldId } }], orderBy: [{ key: 'n', direction: 'asc' }],
  }, { pool })).rows.map(({ n }) => ({ n }))
  return { groupId, refs, collectionId, fieldId, update, read }
}

it('отменяет создание всей иерархии архивированием, физические таблицы и колонки остаются', async () => {
  const { groupId, refs, fieldId, collectionId, read } = await fixture('Отмена создания')
  const undo = context()
  const result = await undoGroup(groupId, undo)
  expect(await undoGroup(groupId, undo)).toEqual(result)
  await expect(undoGroup(groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' })
  const { rows } = await pool.query(`
    select s.archived as section, c.archived as collection, f.archived as field
    from app.sections s join app.collections c on c.section_id = s.id
    join app.fields f on f.collection_id = c.id where s.id = $1
  `, [refs.s])
  expect(rows).toEqual([{ section: true, collection: true, field: true }])
  const physical = await db(pool).execute(sql`
    select deleted, ${column(fieldId)} as n from ${table(collectionId)} order by n
  `)
  expect(physical.rows).toEqual([{ deleted: true, n: 10 }, { deleted: true, n: 20 }])
  const history = await pool.query('select undo_of from app.change_groups where id = $1', [result.groupId])
  expect(history.rows).toEqual([{ undo_of: groupId }])
})

it('конфликт при отмене последней из обратных команд откатывает уже выполненные обратные изменения', async () => {
  const { refs, update, read } = await fixture('Конфликт')
  const group = await applyPlan([update(11), update(21, refs.other)], context())
  await applyPlan([update(12)], context())
  await expect(undoGroup(group.groupId, context())).rejects.toMatchObject({
    code: 'CONFLICT', details: { id: refs.r, expected: 2, actual: 3 },
  })
  expect(await read()).toEqual([{ n: 12 }, { n: 21 }])
  const cancelled = await pool.query('select id from app.change_groups where undo_of = $1', [group.groupId])
  expect(cancelled.rowCount).toBe(0)
})

it('отменяет выбранную группу, сохраняя независимые более поздние изменения и порядок версий', async () => {
  const { refs, update, read, fieldId } = await fixture('Независимые изменения')
  const group = await applyPlan([update(11), update(13), { op: 'renameField', fieldId, name: 'Нагрузка' }], context())
  await applyPlan([update(22, refs.other)], context())
  const undo = await undoGroup(group.groupId, context())
  expect(await read()).toEqual([{ n: 10 }, { n: 22 }])
  const field = await pool.query('select name, version from app.fields where id = $1', [fieldId])
  expect(field.rows).toEqual([{ name: 'Повторы', version: 3 }])
  const changes = await pool.query('select before, after from app.journal where group_id = $1 and kind = $2 order by position', [undo.groupId, 'record'])
  expect(changes.rows).toMatchObject([
    { before: { version: 3, values: { [fieldId]: 13 } }, after: { version: 4, values: { [fieldId]: 11 } } },
    { before: { version: 4, values: { [fieldId]: 11 } }, after: { version: 5, values: { [fieldId]: 10 } } },
  ])
  await expect(applyPlan([{ ...update(88), expectedVersion: 3 }], context())).rejects.toMatchObject({ code: 'CONFLICT' })
})

it('восстанавливает удалённую запись с новой версией и возвращает архивированное поле', async () => {
  const { refs, read, collectionId, fieldId } = await fixture('Удаление')
  const deletion = await applyPlan([
    { op: 'deleteRecord', recordId: refs.r, collectionId },
    { op: 'archiveField', fieldId },
  ], context())
  await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await undoGroup(deletion.groupId, context())
  expect(await read()).toEqual([{ n: 10 }, { n: 20 }])
  const result = await db(pool).execute(sql`select version from ${table(collectionId)} where id = ${refs.r}`)
  expect(result.rows).toEqual([{ version: 3 }])
})

it('не отменяет создание поля с более поздними значениями или коллекции с новыми записями', async () => {
  const { refs, collectionId, groupId, read } = await fixture('Защита зависимостей')
  const added = await applyPlan([
    { op: 'addField', type: 'text', collectionId, name: 'Подход', ref: 'later' },
  ], context())
  await applyPlan([{
    op: 'createRecord', collectionId, values: { [added.refs.later!]: 'Второй', [refs.f!]: 5 },
  }], context())
  await expect(undoGroup(added.groupId, context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  await expect(undoGroup(groupId, context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  expect(await read()).toEqual([{ n: 5 }, { n: 10 }, { n: 20 }])
})

it('не затирает более позднее переименование и не возвращает ссылку на удалённую запись', async () => {
  const { refs, collectionId, fieldId } = await fixture('Названия и ссылки')
  const first = await applyPlan([{ op: 'renameField', fieldId, name: 'Значение' }], context())
  await applyPlan([{ op: 'renameField', fieldId, name: 'Количество' }], context())
  await expect(undoGroup(first.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  const link = await applyPlan([
    { op: 'addField', collectionId, name: 'Предыдущее', type: 'link', targetCollectionId: collectionId, ref: 'p' },
    { op: 'updateRecord', collectionId, recordId: refs.other, values: { $p: refs.r } },
  ], context())
  const removal = await applyPlan([{
    op: 'updateRecord', collectionId, recordId: refs.other, values: { [link.refs.p!]: null },
  }], context())
  await applyPlan([{ op: 'deleteRecord', collectionId, recordId: refs.r }], context())
  await expect(undoGroup(removal.groupId, context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
})

it('архивирует раздел целиком с внутренней связью и сохраняет её при отмене', async () => {
  const { refs, collectionId, read } = await fixture('Внутренняя связь')
  const { refs: linked } = await applyPlan([
    { op: 'createCollection', sectionId: refs.s, name: 'Группы', ref: 'groups' },
    { op: 'createRecord', collectionId: '$groups', ref: 'group', values: {} },
    { op: 'createRelation', sourceCollectionId: collectionId, targetCollectionId: '$groups', name: 'Состав', ref: 'rel' },
    { op: 'linkRecords', relationId: '$rel', sourceId: refs.r, targetId: '$group' },
  ], context())
  await expect(applyPlan([{ op: 'archiveCollection', collectionId }], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  const archive = await applyPlan([{ op: 'archiveSection', sectionId: refs.s }], context())
  await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await undoGroup(archive.groupId, context())
  const result = await runQuery({
    collectionId, aggregates: [{ op: 'relatedCount', key: 'links', relationId: linked.rel }],
  }, { pool })
  expect(result.rows).toEqual([{ links: '1' }])
})

it('восстанавливает удалённую запись без перезаписи архивированного позже поля', async () => {
  const { refs, fieldId, collectionId } = await fixture('Поздний архив')
  const deletion = await applyPlan([{ op: 'deleteRecord', recordId: refs.r, collectionId }], context())
  await applyPlan([{ op: 'archiveField', fieldId }], context())
  await undoGroup(deletion.groupId, context())
  const result = await db(pool).execute(sql`select deleted, ${column(fieldId)} as value from ${table(collectionId)} where id = ${refs.r}`)
  expect(result.rows).toEqual([{ deleted: false, value: 10 }])
})

it('не восстанавливает запись с более не существующей активной ссылкой', async () => {
  const { refs, collectionId } = await fixture('Удалённая цель')
  await applyPlan([
    { op: 'addField', collectionId, type: 'link', targetCollectionId: collectionId, name: 'Связь', ref: 'link' },
    { op: 'updateRecord', collectionId, recordId: refs.other, values: { $link: refs.r } },
  ], context())
  const deletion = await applyPlan([{ op: 'deleteRecord', collectionId, recordId: refs.other }], context())
  await applyPlan([{ op: 'deleteRecord', collectionId, recordId: refs.r }], context())
  await expect(undoGroup(deletion.groupId, context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
})

it.each(['link', 'choice'])('при возвращении поля %s не открывает ссылку на удалённую цель', async (type) => {
  const { refs, collectionId } = await fixture('Возврат поля ' + type)
  const link = type === 'link'
  const { refs: added } = await applyPlan([
    { op: 'addField', collectionId, type, ref: 'ref', name: 'Связь', ...(link ? { targetCollectionId: collectionId } : {}) },
    ...(link ? [] : [{ op: 'addOption', fieldId: '$ref', name: 'Старт', ref: 'option' }]),
    { op: 'updateRecord', collectionId, recordId: refs.other, values: { $ref: link ? refs.r : '$option' } },
  ], context())
  const deletion = await applyPlan([{ op: 'deleteRecord', collectionId, recordId: refs.other }], context())
  const target = await applyPlan([link
    ? { op: 'deleteRecord', collectionId, recordId: refs.r }
    : { op: 'archiveOption', optionId: added.option },
  ], context())
  const archive = await applyPlan([{ op: 'archiveField', fieldId: added.ref }], context())
  await undoGroup(deletion.groupId, context())
  await expect(undoGroup(archive.groupId, context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  if (link) {
    await undoGroup(target.groupId, context())
    await undoGroup(archive.groupId, context())
    const { rows } = await runQuery({ collectionId, select: [{ key: 'ref', field: { fieldId: added.ref } }] }, { pool })
    expect(rows.find(row => row.id === refs.other)?.ref).toMatchObject({ id: refs.r })
  }
})
