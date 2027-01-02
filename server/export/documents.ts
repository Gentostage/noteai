import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import type { Tx } from '../db'
import { entries, entryLinks, tags } from '../db/schema'
import { readRelatedEntries } from '../engine/entry-links'
import { activeEntry, archiveUntil } from '../engine/entry-read'
import { boardCardMarkdown, noteMarkdown, plannerMarkdown, quickMarkdown } from './markdown'
import { documentDirectories } from './paths'
import { array, pages, selectColumns, type Staging } from './staging'

async function documentPaths(tx: Tx, stage: Staging) {
  const tree = await tx.select({
    id: entries.id, parentId: entries.parentId, area: entries.area, title: entries.title, folder: entries.folder,
    shelvedAt: entries.shelvedAt,
  }).from(entries).where(and(eq(entries.archived, false), isNull(entries.expiresAt))).orderBy(entries.position, entries.id)
  const children = Map.groupBy(tree, entry => entry.parentId)
  const paths = new Map<string, string>()
  function visit(parentId: string | null, directory?: string, archive?: string) {
    for (const entry of children.get(parentId) ?? []) {
      const parent = (entry.shelvedAt ? archive : directory) ?? documentDirectories[entry.area]
      if (entry.folder) {
        const path = stage.directory(stage.paths.allocate(parent, entry.title))
        paths.set(entry.id, path + '/')
        // Резервируем имя архива перед колонками, в том числе когда колонка называется «Архив».
        const hasArchive = entry.area === 'boards' && parentId === null
          && children.get(entry.id)?.some(column => children.get(column.id)?.some(card => card.shelvedAt))
        visit(entry.id, path, hasArchive ? stage.directory(stage.paths.allocate(path, 'Архив')) : archive)
      }
      else {
        const path = stage.paths.allocate(parent, entry.title, '.md')
        paths.set(entry.id, path)
        if (children.has(entry.id)) {
          const stem = path.slice(parent.length + 1, -3)
          visit(entry.id, stage.directory(stage.paths.allocate(parent, stem)))
        }
      }
    }
  }
  visit(null)
  if (paths.size !== tree.length) throw new Error('Не удалось собрать дерево записей.')
  return paths
}

export async function* exportDocuments(tx: Tx, stage: Staging, now: Date, timeZone: string) {
  const quickPath = stage.paths.allocate(documentDirectories.planner, 'Быстрые заметки', '.md')
  const paths = await documentPaths(tx, stage)
  const at = now.toISOString()
  const keep = and(eq(entries.archived, false), isNull(entries.clearedAt),
    or(isNull(entries.expiresAt), sql`${archiveUntil(timeZone)} > ${at}::timestamptz`))
  const columns = selectColumns(entries, [
    'id', 'area', 'folder', 'parentId', 'position', 'title', 'body', 'labelSectionId', 'done', 'doneAt',
    'startDate', 'endDate', 'startAt', 'endAt', 'reminder', 'reminderSetAt', 'reminderVersion',
    'expiresAt', 'checkedLines', 'version', 'createdBy', 'createdAt', 'updatedAt', 'pinned', 'template', 'editedAt', 'related',
    'tags', 'important', 'dueDate', 'shelvedAt', 'color',
  ])
  async function* documents() {
    const query = sql`${columns} where ${keep} order by ${entries.position}, ${entries.id}`
    for await (const batch of pages<typeof entries.$inferSelect>(tx, stage.signal, query, 16)) {
      const targetIds = [...new Set(batch.flatMap(entry => entry.related))]
      const targets = await readRelatedEntries(tx, targetIds, at)
      const titles = new Map(targets.map(({ id, title }) => [id, title]))
      const tagIds = [...new Set(batch.flatMap(entry => entry.tags))]
      const activeTags = tagIds.length ? await tx.select({ id: tags.id, name: tags.name }).from(tags)
        .where(and(inArray(tags.id, tagIds), eq(tags.archived, false))) : []
      const tagNames = new Map(activeTags.map(({ id, name }) => [id, name]))
      const rows = []
      for (const entry of batch) {
        const quick = entry.expiresAt !== null
        const path = quick ? (new Date(entry.expiresAt!) > now ? quickPath : null) : paths.get(entry.id)!
        if (path && !quick && !entry.folder) {
          const names = entry.tags.map(id => tagNames.get(id)).filter(name => name !== undefined)
          const contents = entry.area === 'boards' ? boardCardMarkdown(entry, {
            tagNames: names,
            relatedTitles: entry.related.map(id => titles.get(id)).filter(title => title !== undefined),
          })
            : entry.area === 'planner' ? plannerMarkdown(entry, timeZone, names) : noteMarkdown(entry.body, names)
          await stage.write(path, contents)
        }
        rows.push({ ...entry, editedAt: entry.editedAt ?? entry.updatedAt, path })
      }
      yield rows
    }
  }
  async function* quickNotes() {
    let first = true
    const query = sql`${columns} where ${activeEntry(entries, at)} and expires_at is not null order by ${entries.position}, ${entries.id}`
    for await (const batch of pages<typeof entries.$inferSelect>(tx, stage.signal, query, 16)) {
      yield (first ? '' : '\n\n---\n\n') + batch.map(quickMarkdown).join('\n\n---\n\n')
      first = false
    }
  }
  yield* array('entries', documents())
  // Состояния старых сроков нужны только для отмены. Отдаём ответ на текущий срок каждой записи.
  yield* array('reminders', pages(tx, stage.signal, sql`
    select r.entry_id as "entryId", to_json(r.handled_at) as "handledAt", to_json(r.snoozed_until) as "snoozedUntil"
    from ${entries} join app.entry_reminders r on r.entry_id = ${entries.id}
      and r.reminder_version = ${entries.reminderVersion}
    where ${keep} and ${entries.area} = 'planner' order by r.entry_id`))
  await stage.write(quickPath, quickNotes())
  // Сохраняем позиции ссылок, в том числе у неразрешённых. Исчезнувшую
  // цель при восстановлении нельзя подменять похожим названием.
  const links = sql`with kept as (select id from ${entries} where ${keep})
    select l.source_id as "sourceId", l.at, target.id as "targetId", l.heading_at as "headingAt"
    from ${entryLinks} l join kept source on source.id = l.source_id
    left join kept target on target.id = l.target_id order by l.source_id, l.at`
  yield* array('entryLinks', pages(tx, stage.signal, links))
}
