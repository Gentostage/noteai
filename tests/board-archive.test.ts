import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { eq, sql } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import { db } from '../server/db'
import { entries, entryLinks, sidebarGroups } from '../server/db/schema'
import { saveFile } from '../server/files'
import { localFiles } from '../server/files/storage'
import { replaceArchive } from '../server/restore'
import { inspectArchive } from '../server/restore/preview'
import { maxEntryRelations } from '../shared/planner'
import { png } from './image-fixtures'
import { capture, pack, privateStore, replace, settings, signal } from './restore-fixture'
import { withTemporaryDatabase } from './temp-db'

const root = privateStore()

it('выгружает доску с вложением и связями, проверяет архив и восстанавливает его в чистой базе', async () => {
  const ids = {
    board: randomUUID(), column: randomUUID(), card: randomUUID(), folder: randomUUID(), note: randomUUID(),
    task: randomUUID(), removed: randomUUID(), expired: randomUUID(),
  }
  const image = png()
  const body = '## Материалы\n\n![[Эскиз.png]]\n\nСм. [[Размеры]]'
  const related = [ids.task, ids.removed, ids.expired, ids.note]
  const cardPath = 'Доски/Мастерская/В работе/Стеллаж.md'
  const markdown = body + '\n\n## Связано\n\n- Заказать крепёж\n- Размеры\n'
  const snapshot = await withTemporaryDatabase(async (pool) => {
    const database = db(pool)
    await saveFile(pool, localFiles(), randomUUID(), 'Эскиз.png', Readable.from([image]), signal())
    await database.insert(entries).values([
      { id: ids.folder, area: 'notes', folder: true, title: 'Документы' },
      { id: ids.note, area: 'notes', parentId: ids.folder, title: 'Размеры' },
      { id: ids.task, area: 'planner', title: 'Заказать крепёж', done: false },
      { id: ids.removed, area: 'notes', title: 'Старый набросок', archived: true },
      { id: ids.expired, area: 'planner', title: 'Временная запись', expiresAt: sql`now() - interval '1 day'` },
      { id: ids.board, area: 'boards', folder: true, title: 'Мастерская' },
      { id: ids.column, area: 'boards', folder: true, parentId: ids.board, title: 'В работе' },
      { id: ids.card, area: 'boards', parentId: ids.column, title: 'Стеллаж', body, related },
    ])
    await database.insert(entryLinks).values({ sourceId: ids.card, targetId: ids.note, at: body.lastIndexOf('[[') })
    await database.update(sidebarGroups).set({ name: 'Проекты', version: 3 }).where(eq(sidebarGroups.id, 'boards'))
    return capture(pool)
  })

  expect(snapshot.parts.get(cardPath)?.toString()).toBe(markdown)
  expect(snapshot.parts.get('Файлы/Эскиз.png')).toEqual(image)
  expect(snapshot.data.entries).toContainEqual(expect.objectContaining({ id: ids.card, path: cardPath, body, related }))
  expect(snapshot.data.entries).not.toContainEqual(expect.objectContaining({ id: ids.removed }))
  expect(snapshot.data.sidebarGroups).toContainEqual({ id: 'boards', name: 'Проекты', version: 3 })

  vi.stubEnv('NOTEAI_FILES_DIR', join(root(), 'destination'))
  await withTemporaryDatabase(async (pool) => {
    const archive = await inspectArchive(Readable.from([snapshot.bytes]), signal())
    try {
      expect(archive.preview.counts).toMatchObject({ notes: 1, tasks: 2, files: 1 })
      await replaceArchive(settings(pool), archive, signal())
    }
    finally { await archive.dispose() }

    const restored = await capture(pool)
    expect(restored.data).toEqual({ ...snapshot.data, exportedAt: expect.any(String) })
    expect(restored.parts.get(cardPath)?.toString()).toBe(markdown)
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
    ]
    for (const [label, mutate] of invalid) {
      const doc = structuredClone(snapshot.data)
      mutate(doc)
      await expect(replace(pool, await pack(doc, snapshot.parts)), label).rejects.toMatchObject({ code: 'VALIDATION' })
    }
    expect((await capture(pool)).data).toEqual({ ...snapshot.data, exportedAt: expect.any(String) })
  })
}, 30000)
