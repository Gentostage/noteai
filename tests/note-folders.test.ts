import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats, entries, journal } from '../server/db/schema'
import { applyPlan, changeEntries, describeCatalog, findEntries, readEntry, readNotebookTree, undoGroup } from '../server/engine'
import type { ChatScope } from '../shared/chat'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const database = db(pool)
const context = (scope?: ChatScope) => ({ pool, clientId: randomUUID(), source: 'Тест папок', scope })
const get = (id: string) => readEntry(id, { pool })
const invalid = { code: 'VALIDATION' }

async function chat(sectionId: string): Promise<ChatScope> {
  const [chat] = await database.insert(chats).values({ sectionId, title: 'Пробный чат' }).returning()
  return { sectionId, chatId: chat!.id }
}

it('у папки только название, место и метка. Родитель в заметках всегда папка', async () => {
  const { refs } = await changeEntries([
    { op: 'create', ref: 'folder', folder: true, title: 'Тетрадь' },
    { op: 'create', ref: 'note', parentId: '$folder', title: 'Тетрадь', body: 'Содержание' },
  ], context())
  const id = refs.folder!
  expect((await get(id)).entry).toMatchObject({ area: 'notes', folder: true, body: '', childCount: 1 })
  for (const command of [
    { op: 'create', folder: true, title: '  ' },
    { op: 'create', area: 'planner', folder: true, title: 'Папка' },
    { op: 'create', folder: true, title: 'Тетрадь', body: 'Текст' },
    { op: 'create', folder: true, title: 'Тетрадь', startDate: '2034-01-21' },
    { op: 'create', folder: true, title: 'Тетрадь', quick: true },
    { op: 'update', id, body: 'Текст' },
    { op: 'update', id, title: '' },
    { op: 'update', id, done: true },
    { op: 'update', id, startAt: '2034-01-21T11:30Z' },
    { op: 'update', id, append: 'Строка' },
    { op: 'mark', id, done: true },
    { op: 'move', id, area: 'planner', parentId: null },
    { op: 'move', id, parentId: refs.note },
    { op: 'move', id: refs.note, parentId: null, beforeId: id },
    { op: 'create', title: 'Ещё лист', parentId: refs.note },
  ]) await expect(changeEntries([command], context()), command.op).rejects.toMatchObject(invalid)
  expect((await get(id)).entry.version).toBe(1)
  for (const change of ["title = ' '", "body = 'Содержимое'", "area = 'planner'"]) {
    await expect(pool.query('update app.entries set ' + change + ' where id = $1', [id]))
      .rejects.toMatchObject({ code: '23514', constraint: 'entry_folder' })
  }
  const transfer = await changeEntries([{ op: 'move', id: refs.note, area: 'planner', parentId: null }], context())
  expect((await get(refs.note!)).entry).toMatchObject({ area: 'planner', parentId: null, body: 'Содержание' })
  await undoGroup(transfer.groupId, context())
  expect((await get(refs.note!)).entry).toMatchObject({ area: 'notes', parentId: id, body: 'Содержание' })
})

it('повтор запроса, смена версии и встречные переносы двух папок не допускают цикла и частичного плана', async () => {
  const ctx = context()
  const plan = [
    { op: 'create', folder: true, ref: 'a', title: 'Левая' },
    { op: 'create', folder: true, ref: 'b', title: 'Правая' },
    { op: 'create', parentId: '$a', ref: 'note', title: 'Разворот' },
  ]
  const created = await changeEntries(plan, ctx)
  const { a, b, note } = created.refs
  const moves = await Promise.allSettled([[a, b], [b, a]].map(([id, parentId]) => changeEntries([
    { op: 'move', id, parentId, expectedVersion: 1 },
  ], context())))
  expect(moves.filter(item => item.status === 'fulfilled')).toHaveLength(1)
  expect(moves.find(item => item.status === 'rejected')).toMatchObject({ reason: invalid })
  const folders = (await readNotebookTree({ pool })).items.filter(item => item.id === a || item.id === b)
  const root = folders.find(item => !item.parentId)!
  const nested = folders.find(item => item.parentId)!
  expect(nested).toMatchObject({ version: 2, parentId: root.id })
  expect((await get(note!)).entry.parentId).toBe(a)
  await expect(changeEntries([
    { op: 'update', id: root.id, title: 'Промежуточный заголовок' },
    { op: 'delete', id: nested.id, expectedVersion: 1 },
  ], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect((await get(root.id)).entry.title).toBe(root.title)
  expect(await changeEntries(plan, ctx)).toEqual(created)
  expect(await database.select().from(journal).where(eq(journal.groupId, created.groupId))).toHaveLength(3)
  await expect(undoGroup(created.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect((await get(nested.id)).entry.parentId).toBe(root.id)
})

it('метка корня действует на всё дерево. Чужой чат не видит папки и не может менять содержимое', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Этюды', ref: 'a' }, { op: 'createSection', name: 'Рисунки', ref: 'b' },
  ], context())
  const a = await chat(refs.a!)
  const b = await chat(refs.b!)
  const planner = await chat((await describeCatalog({ pool })).planner!.id)
  const denied = { code: 'SCOPE_VIOLATION' }
  const { refs: root } = await changeEntries([{ op: 'create', folder: true, title: 'Общее', ref: 'dest' }], context(b))
  const { refs: local } = await changeEntries([
    { op: 'create', folder: true, title: 'Общее', ref: 'f' },
    { op: 'create', folder: true, title: 'Листы', ref: 'sub', parentId: '$f' },
    { op: 'create', ref: 'note', title: 'Первая', parentId: '$sub' },
  ], context(a))
  const ids = (scope: ChatScope) => readNotebookTree({ pool, scope }).then(tree => tree.items.map(item => item.id).sort())
  expect(await ids(a)).toEqual(Object.values(local).sort())
  expect(await ids(b)).toEqual([root.dest])
  await expect(ids(planner)).rejects.toMatchObject(denied)
  await expect(changeEntries([{ op: 'create', folder: true, title: 'Общее' }], context(planner))).rejects.toMatchObject(denied)
  await expect(findEntries({ folder: true }, { pool, scope: planner })).rejects.toMatchObject(denied)
  for (const cmd of [
    { op: 'create', folder: true, title: 'Вложение', parentId: root.dest },
    { op: 'move', id: local.sub, parentId: root.dest },
    { op: 'update', id: local.f, labelSectionId: refs.b },
    { op: 'delete', id: root.dest },
  ]) await expect(changeEntries([cmd], context(a))).rejects.toMatchObject(denied)
  const moved = await changeEntries([{ op: 'move', id: local.f, parentId: root.dest }], context())
  expect(await ids(a)).toEqual([])
  expect(await ids(b)).toEqual([root.dest, ...Object.values(local)].sort())
  expect((await get(local.note!)).entry.labelSectionId).toBe(refs.b)
  await undoGroup(moved.groupId, context())
  expect(await ids(a)).toEqual(Object.values(local).sort())
  expect((await get(local.note!)).entry.labelSectionId).toBe(refs.a)
  const deletion = await changeEntries([{ op: 'delete', id: local.f }], context())
  expect(await ids(a)).toEqual([])
  await undoGroup(deletion.groupId, context())
  expect(await ids(a)).toEqual(Object.values(local).sort())
  expect((await get(local.note!)).path.map(node => node.id)).toEqual([local.f, local.sub])
})

it('ограничивает вложенность папок и поднимает лишние уровни при превращении дел в заметки', async () => {
  const folders = Array.from({ length: 5 }, (_, i) => ({
    op: 'create', folder: true, ref: 'f' + i, title: 'Том ' + i, parentId: i ? '$f' + (i - 1) : null,
  }))
  const branch = Array.from({ length: 5 }, (_, i) => ({
    op: 'create', area: 'planner', ref: 'p' + i, title: 'Запись ' + i, parentId: i ? '$p' + (i - 1) : null,
  }))
  const { refs } = await changeEntries([...folders, ...branch, { op: 'create', folder: true, ref: 'more', title: 'Отдельно' }], context())
  await expect(changeEntries([{ op: 'move', id: refs.f0, parentId: refs.more }], context()))
    .rejects.toMatchObject({ code: 'DEPENDENCY' })
  expect((await get(refs.f0!)).entry.parentId).toBeNull()
  const moved = await changeEntries([{ op: 'move', id: refs.p0, area: 'notes', parentId: refs.f3 }], context())
  for (let i = 0; i < 5; i++) {
    const row = await get(refs['p' + i]!)
    expect(row.path).toHaveLength(5)
    expect(row.path.at(-1)?.title).toBe('Запись ' + Math.min(i, 3))
    expect(row.entry).toMatchObject({ area: 'notes', folder: false, version: 2 })
  }
  await undoGroup(moved.groupId, context())
  expect((await get(refs.p4!)).path.map(item => item.id)).toEqual([refs.p0, refs.p1, refs.p2, refs.p3])
  expect((await get(refs.f3!)).children.map(item => item.id)).toEqual([refs.f4])
})

it('лёгкое дерево сортирует папки и заметки до разбиения списка на страницы и не читает содержимое', async () => {
  const rows = await database.insert(entries).values(Array.from({ length: 50 }, (_, i) => ({
    area: 'notes' as const, folder: true, title: 'Папка ' + (50 - i),
  }))).returning({ id: entries.id })
  await database.insert(entries).values(Array.from({ length: 300 }, (_, i) => ({
    parentId: rows[i % rows.length]!.id, area: 'notes' as const, title: 'Страница ' + (300 - i), body: 'Только внутри '.repeat(100),
  })))
  const { items } = await readNotebookTree({ pool })
  const folders = items.filter(item => item.title.startsWith('Папка '))
  const pages = items.filter(item => item.title.startsWith('Страница '))
  expect(folders.map(item => item.title)).toEqual(Array.from({ length: 50 }, (_, i) => 'Папка ' + (i + 1)))
  expect(pages).toHaveLength(300)
  for (const item of items) expect(Object.keys(item).sort()).toEqual(['folder', 'id', 'parentId', 'title', 'version'])
  const parentId = rows[0]!.id
  const children = pages.filter(item => item.parentId === parentId)
  const slice = await findEntries({ parentId, area: 'notes', list: 'tree', limit: 3, offset: 2 }, { pool })
  expect(slice.items.map(item => item.id)).toEqual(children.slice(2, 5).map(item => item.id))
  expect(slice.more).toBe(true)
  expect((await get(parentId)).children.map(item => item.id)).toEqual(children.map(item => item.id))
})
