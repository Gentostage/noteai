import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { entries, entryLinks, tags } from '../server/db/schema'
import { changeEntries, undoGroup } from '../server/engine'
import { indexLegacyLinks } from '../server/engine/entry-links'
import { capture, context, pack, privateStore, replace } from './restore-fixture'
import { temporaryDatabase, withTemporaryDatabase } from './temp-db'

privateStore()

// До 0035 обратная черта перед подписью попадала в длину названия.
// После прежних 300 символов эта ссылка не получала строки в индексе.
const cell = `\n\n| Материал |\n| --- |\n| [[${'Я'.repeat(300)}\\|подпись]] |`

it('миграция 0035 сохраняет прежнюю ссылку с #, закрепление и теги дела', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  try {
    await instance.create()
    const migrations = readMigrationFiles({ migrationsFolder: './drizzle' })
    for (const migration of migrations.slice(0, 35)) await pool.query(migration.sql.join('\n'))
    const body = '[[План#эскиз]]' + cell
    const [source, target, task, tag] = Array.from({ length: 4 }, () => randomUUID())
    await pool.query("insert into app.tags (id, name, color) values ($1, 'Набросок', 'gray')", [tag])
    await pool.query(`insert into app.entries (id, area, title, body, pinned, version, tags, updated_at) values
      ($1, 'notes', 'Черновик', $5, true, 4, '{}', '2033-06-11 08:04:02+00'),
      ($2, 'notes', 'План#эскиз', '', false, 1, '{}', '2033-06-11 08:04:02+00'),
      ($3, 'planner', 'Подготовить лист', '', false, 2, array[$4::uuid], '2033-06-11 08:04:02+00')`, [source, target, task, tag, body])
    await pool.query('insert into app.entry_links (source_id, at, target_id) values ($1, 0, $2)', [source, target])
    for (const migration of migrations.slice(35)) await pool.query(migration.sql.join('\n'))

    await indexLegacyLinks(pool)
    await indexLegacyLinks(pool)
    expect(await db(pool).select().from(entryLinks).orderBy(entryLinks.at)).toEqual([
      { sourceId: source, at: 0, targetId: target, headingAt: null },
      { sourceId: source, at: body.lastIndexOf('[['), targetId: null, headingAt: null },
    ])
    expect(await db(pool).select().from(entries)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: source, pinned: true, template: false, version: 4, body }),
      expect.objectContaining({ id: task, tags: [tag], template: false, version: 2 }),
    ]))

    await pool.query(`update app.entries set template = true, tags = array[$3::uuid], updated_at = '2033-06-12 08:00:00+00'
      where id in ($1, $2)`, [source, target, tag])
    expect((await pool.query('select template, edited_at from app.entries where id = $1', [source])).rows)
      .toEqual([{ template: true, edited_at: new Date('2033-06-11T08:04:02Z') }])
    expect((await pool.query("update app.entries set area = 'planner' where id = $1 returning template, pinned, tags", [source])).rows)
      .toEqual([{ template: false, pinned: false, tags: [tag] }])
    expect((await pool.query('update app.entries set archived = true where id = $1 returning template', [target])).rows)
      .toEqual([{ template: false }])

    await expect(pool.query('update app.entries set template = true where id = $1', [source]))
      .rejects.toMatchObject({ code: '23514', constraint: 'entry_template' })
    await expect(pool.query("insert into app.entries (area, title, folder, tags) values ('notes', 'Папка', true, array[$1::uuid])", [tag]))
      .rejects.toMatchObject({ code: '23514', constraint: 'entry_card' })
    await expect(pool.query('insert into app.entries (title, expires_at, tags) values (\'Быстрая заметка\', now(), array[$1::uuid])', [tag]))
      .rejects.toMatchObject({ code: '23514', constraint: 'entry_card' })
    for (const offset of [0, 299]) {
      await expect(pool.query('update app.entry_links set heading_at = $1', [offset]))
        .rejects.toMatchObject({ code: '23514', constraint: 'entry_link_heading' })
    }
  }
  finally { await instance.close() }
})

it('переносит шаблон, теги и смещение заголовка в UTF-16 через ZIP формата 8', () =>
  withTemporaryDatabase(async (source) => {
    const [note, target, archived, visibleTag, archivedTag] = Array.from({ length: 5 }, () => randomUUID())
    const title = '🧩План#эскиз'
    const header = '---\r\nформат: макет\r\n---\r\n\r\n'
    const first = `[[  ${title}#Раздел|подпись]]`
    const second = `[[${title}]]`
    const missing = '[[Убранный#Раздел]]'
    const body = `${header}${first} и ${second}\r\n${missing}`
    const text = body.replaceAll('\r\n', '\n')
    const database = db(source)
    await database.insert(tags).values([
      { id: visibleTag, name: 'Эскиз', color: 'green' },
      { id: archivedTag, name: 'Прежний', color: 'blue', archived: true },
    ])
    await database.insert(entries).values([
      { id: note, area: 'notes', title: 'Черновик', template: true, body, tags: [archivedTag!, visibleTag!] },
      { id: target, area: 'notes', title, body: '# Раздел' },
      { id: archived, area: 'notes', title: 'Убранный', archived: true },
    ])
    const links = [
      { sourceId: note!, targetId: target!, at: text.indexOf(first), headingAt: title.length },
      { sourceId: note!, targetId: target!, at: text.indexOf(second), headingAt: null },
      { sourceId: note!, targetId: archived!, at: text.indexOf(missing), headingAt: 'Убранный'.length },
    ]
    await database.insert(entryLinks).values(links)

    const { data, bytes, parts } = await capture(source)
    const path = 'Заметки/Черновик.md'
    const storedLinks = [links[0], links[1], { ...links[2], targetId: null }]
    expect(data.formatVersion).toBe(8)
    expect(data.entries).toMatchObject([
      { id: note, template: true, tags: [archivedTag, visibleTag], body },
      { id: target, template: false, tags: [] },
    ])
    expect(data.entryLinks).toEqual(storedLinks)
    expect(parts.get(path)?.toString()).toBe(body.replace(header, header.replace('формат', 'tags: ["Эскиз"]\r\nформат')))
    expect(parts.get(`Заметки/${title}.md`)?.toString()).toBe('# Раздел')

    await withTemporaryDatabase(async (destination) => {
      await replace(destination, bytes)
      expect((await db(destination).select().from(entryLinks).orderBy(entryLinks.at))).toEqual(storedLinks)
      const restored = await capture(destination)
      expect(restored.data).toEqual({ ...data, exportedAt: expect.any(String) })
      expect(restored.parts.get(path)).toEqual(parts.get(path))
      await expect(replace(destination, await pack({ ...data, formatVersion: 7 }, parts))).rejects.toThrow('с версии 8')

      await changeEntries([{ op: 'create', area: 'notes', title: 'Убранный#Раздел' }], context(destination))
      const readLinks = (sourceId: string) => db(destination).select().from(entryLinks)
        .where(eq(entryLinks.sourceId, sourceId)).orderBy(entryLinks.at)
      const edited = await changeEntries([{
        op: 'update', id: note, expectedVersion: 1, append: 'Уточнение к черновику',
      }], context(destination))
      expect(await readLinks(note!)).toEqual(storedLinks)
      await undoGroup(edited.groupId, context(destination))
      expect(await readLinks(note!)).toEqual(storedLinks)

      const copied = await changeEntries([{ op: 'copy', id: note, expectedVersion: 3, ref: 'copy' }], context(destination))
      const applied = await changeEntries([{ op: 'applyTemplate', id: note, expectedVersion: 3 }], context(destination))
      for (const id of [copied.refs.copy!, applied.refs.note!]) {
        expect(await readLinks(id)).toEqual(storedLinks.map(link => ({ ...link, sourceId: id })))
      }
    })
  }))

it('читает форматы 1–7 без признака шаблона и позиции заголовка и сохраняет цель с # в названии', () =>
  withTemporaryDatabase(async (pool) => {
    const note = randomUUID()
    const title = 'Сборка#проба'
    const database = db(pool)
    const body = `[[${title}]]` + cell
    await database.insert(entries).values({ id: note, area: 'notes', title, body })
    await database.insert(entryLinks).values([{ sourceId: note, at: 0, targetId: note }, { sourceId: note, at: body.lastIndexOf('[[') }])
    const { data, parts } = await capture(pool)
    const incomplete = { ...data, entryLinks: data.entryLinks.slice(0, 1) }
    await expect(replace(pool, await pack(incomplete, parts))).rejects.toThrow('Ссылки в архиве')
    for (const formatVersion of [1, 2, 3, 4, 5, 6, 7]) {
      const old = structuredClone(incomplete)
      old.formatVersion = formatVersion
      delete old.entries[0].template
      delete old.entryLinks[0].headingAt
      if (formatVersion < 7) delete old.entries[0].important
      if (formatVersion < 4) delete old.tableFilters
      if (formatVersion < 3) delete old.tags
      await replace(pool, await pack(old, parts))
      expect((await capture(pool)).data).toEqual({ ...data, exportedAt: expect.any(String) })
    }
  }))
