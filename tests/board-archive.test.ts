import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { eq, sql } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import { db } from '../server/db'
import { entries, entryLinks, sidebarGroups, tags } from '../server/db/schema'
import { saveFile } from '../server/files'
import { localFiles } from '../server/files/storage'
import { replaceArchive } from '../server/restore'
import { inspectArchive } from '../server/restore/preview'
import { maxCardTags } from '../shared/boards'
import { maxEntryRelations } from '../shared/planner'
import { png } from './image-fixtures'
import { capture, pack, privateStore, replace, settings, signal } from './restore-fixture'
import { withTemporaryDatabase } from './temp-db'

const root = privateStore()

it('восстанавливает доску с тегами, сроками, архивом, цветом колонки, вложением и связями', async () => {
  const ids = {
    board: randomUUID(), column: randomUUID(), card: randomUUID(), folder: randomUUID(), note: randomUUID(),
    task: randomUUID(), removed: randomUUID(), expired: randomUUID(),
    shelved: randomUUID(), archiveColumn: randomUUID(), accent: randomUUID(), deletedTag: randomUUID(), draft: randomUUID(),
  }
  const image = png()
  const body = '## Материалы\n\n![[Эскиз.png]]\n\nСм. [[Размеры]]'
  const related = [ids.task, ids.removed, ids.expired, ids.note]
  const cardTags = [ids.draft, ids.deletedTag, ids.accent]
  const dueDate = '2033-06-16'
  const shelvedAt = '2033-06-11T08:20:00.123456+00:00'
  const cardPath = 'Доски/Мастерская/В работе/Стеллаж.md'
  const archivedPath = 'Доски/Мастерская/Архив/Стеллаж.md'
  const markdown = body + '\n\n**Теги** Черновик, Акцент\n\n**Срок** 2033-06-16\n\n## Связано\n\n- Заказать крепёж\n- Размеры\n'
  const tagRows = [
    { id: ids.accent, name: 'Акцент', color: 'blue', version: 1, archived: false },
    { id: ids.deletedTag, name: 'АКЦЕНТ', color: 'orange', version: 2, archived: true },
    { id: ids.draft, name: 'Черновик', color: 'green', version: 1, archived: false },
  ] as const
  const snapshot = await withTemporaryDatabase(async (pool) => {
    const database = db(pool)
    await saveFile(pool, localFiles(), randomUUID(), 'Эскиз.png', Readable.from([image]), signal())
    await database.insert(tags).values([...tagRows])
    await database.insert(entries).values([
      { id: ids.folder, area: 'notes', folder: true, title: 'Документы' },
      { id: ids.note, area: 'notes', parentId: ids.folder, title: 'Размеры' },
      { id: ids.task, area: 'planner', title: 'Заказать крепёж', done: false },
      { id: ids.removed, area: 'notes', title: 'Старый набросок', archived: true },
      { id: ids.expired, area: 'planner', title: 'Временная запись', expiresAt: sql`now() - interval '1 day'` },
      { id: ids.board, area: 'boards', folder: true, title: 'Мастерская' },
      { id: ids.column, area: 'boards', folder: true, parentId: ids.board, title: 'В работе', color: 'purple' },
      { id: ids.archiveColumn, area: 'boards', folder: true, parentId: ids.board, title: 'Архив' },
      { id: ids.card, area: 'boards', parentId: ids.column, title: 'Стеллаж', body, related, tags: cardTags, dueDate },
      { id: ids.shelved, area: 'boards', parentId: ids.column, title: 'Стеллаж', body: 'Старый вариант', shelvedAt, tags: [ids.accent] },
    ])
    await database.insert(entryLinks).values({ sourceId: ids.card, targetId: ids.note, at: body.lastIndexOf('[[') })
    await database.update(sidebarGroups).set({ name: 'Проекты', version: 3 }).where(eq(sidebarGroups.id, 'boards'))
    return capture(pool)
  })

  expect(snapshot.parts.get(cardPath)?.toString()).toBe(markdown)
  expect(snapshot.parts.get(archivedPath)?.toString()).toBe('Старый вариант\n\n**Теги** Акцент')
  expect(snapshot.parts.has('Доски/Мастерская/Архив (2)/')).toBe(true)
  expect(snapshot.parts.get('Файлы/Эскиз.png')).toEqual(image)
  expect(snapshot.data.tags).toEqual(expect.arrayContaining([...tagRows]))
  expect(snapshot.data.entries).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: ids.card, path: cardPath, body, related, tags: cardTags, dueDate }),
    expect.objectContaining({ id: ids.shelved, path: archivedPath, parentId: ids.column, shelvedAt }),
    expect.objectContaining({ id: ids.column, color: 'purple' }),
  ]))
  expect(snapshot.data.entries).not.toContainEqual(expect.objectContaining({ id: ids.removed }))
  expect(snapshot.data.sidebarGroups).toContainEqual({ id: 'boards', name: 'Проекты', version: 3 })

  vi.stubEnv('NOTEAI_FILES_DIR', join(root(), 'destination'))
  await withTemporaryDatabase(async (pool) => {
    await db(pool).insert(tags).values({ name: 'Тег до замены', color: 'gray' })
    const archive = await inspectArchive(Readable.from([snapshot.bytes]), signal())
    try {
      expect(archive.preview.counts).toMatchObject({ notes: 1, tasks: 2, files: 1 })
      await replaceArchive(settings(pool), archive, signal())
    }
    finally { await archive.dispose() }

    const restored = await capture(pool)
    expect(restored.data).toEqual({ ...snapshot.data, exportedAt: expect.any(String) })
    expect(restored.parts.get(cardPath)?.toString()).toBe(markdown)
    expect(restored.parts.get(archivedPath)?.toString()).toBe(snapshot.parts.get(archivedPath)?.toString())
    expect(restored.parts.get('Файлы/Эскиз.png')).toEqual(image)

    const row = (doc: typeof snapshot.data, id: string) => doc.entries.find((item: { id: string }) => item.id === id)
    const invalid: [string, (doc: typeof snapshot.data) => void][] = [
      ['потерян список связей', doc => delete row(doc, ids.card).related],
      ['повтор связи', doc => row(doc, ids.card).related = [ids.note, ids.note]],
      ['связь у колонки', doc => row(doc, ids.column).related = [ids.note]],
      ['связь у заметки', doc => row(doc, ids.note).related = [ids.task]],
      ['связь на папку', doc => row(doc, ids.card).related = [ids.folder]],
      ['связь на карточку', doc => row(doc, ids.card).related = [ids.card]],
      ['не UUID', doc => row(doc, ids.card).related = ['Размеры']],
      ['слишком много связей', doc => row(doc, ids.card).related = Array.from({ length: maxEntryRelations + 1 }, () => randomUUID())],
      ['пустое название', doc => row(doc, ids.card).title = '\u00A0'],
      ['карточка прямо в доске', doc => row(doc, ids.card).parentId = ids.board],
      ['карточка как цель Markdown', doc => doc.entryLinks[0].targetId = ids.card],
      ['доска без группы панели', doc => doc.sidebarGroups = doc.sidebarGroups.filter((group: { id: string }) => group.id !== 'boards')],
      ['ссылка на пропавший тег', doc => doc.tags = doc.tags.filter((tag: { id: string }) => tag.id !== ids.deletedTag)],
      ['повтор тега', doc => row(doc, ids.card).tags = [ids.draft, ids.draft]],
      ['слишком много тегов', doc => row(doc, ids.card).tags = Array.from({ length: maxCardTags + 1 }, () => randomUUID())],
      ['тег папки заметок', doc => row(doc, ids.folder).tags = [ids.accent]],
      ['срок колонки', doc => row(doc, ids.column).dueDate = dueDate],
      ['неверное время архивации', doc => row(doc, ids.shelved).shelvedAt = '2033-06-11'],
      ['цвет доски', doc => row(doc, ids.board).color = 'blue'],
      ['неизвестный цвет', doc => row(doc, ids.column).color = 'pink'],
      ['одно имя у двух активных тегов', doc => doc.tags.find((tag: { id: string }) => tag.id === ids.deletedTag).archived = false],
    ]
    for (const [label, mutate] of invalid) {
      const doc = structuredClone(snapshot.data)
      mutate(doc)
      await expect(replace(pool, await pack(doc, snapshot.parts)), label).rejects.toMatchObject({ code: 'VALIDATION' })
    }
    expect((await capture(pool)).data).toEqual({ ...snapshot.data, exportedAt: expect.any(String) })

    const legacy = structuredClone(snapshot.data)
    legacy.formatVersion = 2
    delete legacy.tags
    legacy.entries = legacy.entries.filter((item: { id: string }) => item.id !== ids.shelved)
    for (const item of legacy.entries) {
      delete item.tags
      delete item.dueDate
      delete item.shelvedAt
      delete item.color
    }
    await replace(pool, await pack(legacy, snapshot.parts))
    const legacyRestored = await capture(pool)
    expect(legacyRestored.data.tags).toEqual([])
    expect(row(legacyRestored.data, ids.card)).toMatchObject({ tags: [], dueDate: null, shelvedAt: null, color: null, related })
  })
}, 30000)
