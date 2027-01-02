import { randomUUID } from 'node:crypto'
import { eq, getTableColumns } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { PgDialect, type PgSession } from 'drizzle-orm/pg-core'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { entries, journal, sections } from '../server/db/schema'
import { changeEntries, readEntry, readNotebookTree, undoGroup } from '../server/engine'
import { groupsBefore0031 } from './legacy-groups'
import { temporaryDatabase } from './temp-db'

async function oldDatabase() {
  const instance = temporaryDatabase()
  const { pool } = instance
  const database = db(pool)
  const config = { migrationsFolder: './drizzle' }
  const files = readMigrationFiles(config)
  const dialect = new PgDialect()
  const migrate = (end?: number) => dialect.migrate(files.slice(0, end), database._.session as PgSession, config)
  const {
    folder, reminder: _reminder, reminderSetAt: _setAt, reminderVersion: _reminderVersion,
    pinned: _pinned, template: _template, editedAt: _editedAt, related: _related,
    important: _important, tags: _tags, dueDate: _dueDate, shelvedAt: _shelvedAt, color: _color, ...oldFields
  } = getTableColumns(entries)
  const context = () => ({ pool, clientId: randomUUID(), source: 'Тест прежних снимков' })
  try {
    await instance.create()
    await migrate(19)
    const [notes] = await database.select().from(sections).where(eq(sections.builtin, 'notes'))
    const [label] = await database.insert(sections).values({ name: 'Зарисовки' }).returning()
    async function add(title: string, parentId: string | null = null, archived = false, body = '', area = 'notes') {
      const id = randomUUID()
      await pool.query(`insert into app.entries (id, area, title, body, parent_id, label_section_id, archived, version)
        values ($1,$2,$3,$4,$5,$6,$7,8)`, [id, area, title, body, parentId, label!.id, archived])
      const [row] = await database.select(oldFields).from(entries).where(eq(entries.id, id))
      return row!
    }
    type Row = Awaited<ReturnType<typeof add>>
    async function group(...edits: [Row, Partial<Row> | null][]) {
      const [change] = await database.insert(groupsBefore0031).values({
        clientId: randomUUID(), source: 'Старая группа', schemaVersion: 0, refs: {},
      }).returning()
      for (const [pos, [after, original]] of edits.entries()) {
        const before = original && { ...after, ...original, version: after.version - 1 }
        await pool.query(`insert into app.journal (group_id, position, kind, parent_id, before, after)
          values ($1, $2, 'entry', $3, $4, $5)`, [change!.id, pos, notes!.id, before, after])
      }
      return change!.id
    }
    const rows = () => database.select({ ...oldFields, folder }).from(entries).orderBy(entries.position)
    const get = (id: string) => readEntry(id, { pool })
    const undo = (id: string) => undoGroup(id, context())
    const history = () => database.select().from(journal).orderBy(journal.groupId, journal.position)
    return { pool, add, group, migrate, rows, history, get, undo, context, close: instance.close }
  } catch (error) {
    await instance.close()
    throw error
  }
}

it('0018 → 0019 сохраняет тексты, версии, привязки и старый журнал, поднимает папки глубже пятой', async () => {
  const { pool, add, group, rows, history, migrate, get, undo, context, close } = await oldDatabase()
  try {
    const top = await add('Эскизы', null, false, '# Шрифт\r\n  Наброски  ')
    const mid = await add('Тетради', top.id)
    const target = await add('Контур', mid.id, false, 'Набор штрихов')
    const source = await add('Линии', mid.id, false, 'См. [[Контур]]')
    await pool.query('insert into app.entry_links (source_id, "at", target_id) values ($1, 4, $2)', [source.id, target.id])
    const edit = await group([source, { body: 'См. [[Контур]] и другие страницы' }])
    const old = await add('Архив', mid.id, true, 'Недоступный текст')
    const deleted = await group([old, { archived: false }])
    let previous = target
    for (let i = 0; i < 5; i++) previous = await add('Лист ' + i, previous.id)
    const original = await history()
    await migrate()
    const result = await rows()
    expect(result.filter(item => item.folder)).toHaveLength(7)
    for (const row of [top, mid, target, source, old, previous]) {
      const stored = result.find(item => item.id === row.id)!
      const parent = result.find(item => item.id === stored.parentId)!
      expect(parent).toMatchObject({ folder: true, labelSectionId: row.labelSectionId, area: 'notes', body: '' })
      expect(stored).toEqual({ ...row, parentId: parent.id, folder: false })
    }
    expect((await get(top.id)).path.map(node => node.title)).toEqual(['Эскизы'])
    expect((await get(previous.id)).path.map(node => node.title)).toEqual(['Эскизы', 'Тетради', 'Контур', 'Лист 0', 'Лист 3'])
    expect((await get(source.id)).links).toEqual([{ at: 4, targetId: target.id, title: 'Контур', area: 'notes' }])
    expect((await get(target.id)).backlinks).toMatchObject([{ id: source.id, excerpt: 'См. Контур' }])
    await expect(get(old.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await history()).toEqual(original)
    await migrate()
    expect(await rows()).toEqual(result)
    const folderId = (await get(source.id)).entry.parentId!
    await changeEntries([{ op: 'update', id: folderId, title: 'Альбомы' }], context())
    await undo(edit)
    const reverted = await get(source.id)
    expect(reverted.entry).toMatchObject({ parentId: folderId, body: 'См. [[Контур]] и другие страницы', version: 9 })
    expect(reverted.links).toMatchObject([{ targetId: target.id }])
    await undo(deleted)
    expect((await get(old.id)).path.map(node => node.title)).toEqual(['Эскизы', 'Альбомы'])
    expect((await get(old.id)).entry.body).toBe('Недоступный текст')
  } finally { await close() }
})

it('старая отмена возвращает удалённое дерево с папками, а отмена создания не оставляет пустых папок', async () => {
  const { pool, add, group, rows, migrate, get, undo, close } = await oldDatabase()
  try {
    const a = await add('Оттиски', null, true)
    const b = await add('Гравюры', a.id, true)
    const c = await add('Проба', b.id, true, 'Страница 7')
    const deleted = await group([a, { archived: false }], [b, { archived: false }], [c, { archived: false }])
    const d = await add('Оттиски')
    const e = await add('Набросок', d.id)
    const created = await group([d, null], [e, null])
    await migrate()
    expect((await readNotebookTree({ pool })).items).toHaveLength(3)
    await undo(created)
    expect((await readNotebookTree({ pool })).items).toHaveLength(0)
    await undo(deleted)
    expect((await get(c.id)).path.map(node => node.title)).toEqual(['Оттиски', 'Гравюры'])
    const active = (await rows()).filter(row => !row.archived)
    expect(active).toHaveLength(5)
    expect(active.filter(row => row.folder)).toHaveLength(2)
    for (const row of active) {
      if (row.parentId) expect(active.find(parent => parent.id === row.parentId)?.folder).toBe(true)
    }
  } finally { await close() }
})

it('отмена старого переноса в корень создаёт недостающую папку и не путает тёзок', async () => {
  const { add, group, migrate, get, undo, close } = await oldDatabase()
  try {
    const parent = await add('Схемы')
    const other = await add('Схемы')
    const kept = await add('Фрагмент', other.id)
    const moved = await add('Шаблон')
    const transfer = await group([moved, { parentId: parent.id }])
    await migrate()
    const unaffected = await get(kept.id)
    await undo(transfer)
    const path = (await get(parent.id)).path
    expect(path.map(item => item.title)).toEqual(['Схемы'])
    expect((await get(moved.id)).path).toEqual(path)
    expect(unaffected.path).not.toEqual(path)
    expect(await get(kept.id)).toEqual(unaffected)
  } finally { await close() }
})

it('старый перенос в ежедневник отменяется вместе с потомками и создаёт папки', async () => {
  const { add, group, migrate, get, undo, close } = await oldDatabase()
  try {
    const root = await add('Набор', null, false, 'Содержание', 'planner')
    const child = await add('Страница', root.id, false, 'Текст', 'planner')
    const moved = await group([root, { area: 'notes' }], [child, { area: 'notes' }])
    await migrate()
    await undo(moved)
    expect((await get(child.id)).entry).toMatchObject({ area: 'notes', body: 'Текст' })
    expect((await get(root.id)).path).toEqual((await get(child.id)).path)
    expect((await get(child.id)).path.map(row => row.title)).toEqual(['Набор'])
  } finally { await close() }
})

it('старая отмена переносит готовую папку целиком под родителя, которому папку ещё предстоит создать', async () => {
  const { add, group, migrate, get, undo, close } = await oldDatabase()
  try {
    const root = await add('Исходный набор')
    const moved = await add('Работы')
    const leaf = await add('Линогравюра', moved.id)
    const transfer = await group([moved, { parentId: root.id }])
    await migrate()
    const originalFolder = (await get(leaf.id)).entry.parentId
    await undo(transfer)
    const result = await get(leaf.id)
    expect(result.entry.parentId).toBe(originalFolder)
    expect(result.path.map(node => node.title)).toEqual(['Исходный набор', 'Работы'])
    expect((await get(moved.id)).path).toEqual(result.path)
    expect((await get(root.id)).entry.parentId).toBe(result.path[0]!.id)
  } finally { await close() }
})
