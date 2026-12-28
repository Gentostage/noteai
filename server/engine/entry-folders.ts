import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Tx } from '../db'
import { entries, legacyNoteFolders, sections, type Change, type PlannerEntry } from '../db/schema'
import { EngineError } from './errors'
import type { ChatAccess } from './scope'

function activeNote(row: PlannerEntry) {
  return row.area === 'notes' && !row.archived && !row.folder
}

export function legacyPlacement({ kind, before, after }: Change) {
  if (kind !== 'entry' || !('body' in after) || Object.hasOwn(before ?? after, 'folder')) return false
  return !before || ('body' in before && (before.parentId !== after.parentId || before.area !== after.area
    || before.archived !== after.archived || before.labelSectionId !== after.labelSectionId))
}

// При переносе глубокой ветки папки, не поместившиеся на пятом уровне,
// становятся соседями пятой. Обычное перемещение папок проверяет checkEntryTree.
function container(parentId: string | null, parents: Map<string, string | null>) {
  const path = new Set<string>()
  for (let id = parentId; id; id = parents.get(id) ?? null) {
    if (path.has(id)) throw new EngineError('DEPENDENCY', 'Нельзя вложить папку в саму себя.')
    path.add(id)
  }
  return [...path].at(-4) ?? parentId
}

// У записей из ежедневника и старых снимков parentId ещё указывает на запись.
// Расставляем их внутри той же транзакции до проверки дерева и записи журнала.
// Версия перемещённой записи уже выросла, второй правки у неё нет.
export async function arrangeNoteFolders(tx: Tx, changes: Change[], now: Date, access?: ChatAccess, legacy = false) {
  const sources = new Map<string, PlannerEntry>()
  for (const { after } of changes) if ('body' in after) sources.set(after.id, after)
  const parents = new Set<string>()
  for (const row of sources.values()) if (activeNote(row) && row.parentId) parents.add(row.parentId)

  const existing = new Map<string, PlannerEntry>()
  const external = new Set<string>()
  if (legacy) {
    const matches = await tx.select({ noteId: legacyNoteFolders.noteId, folder: entries }).from(legacyNoteFolders)
      .innerJoin(entries, eq(entries.id, legacyNoteFolders.folderId))
      .where(inArray(legacyNoteFolders.noteId, [...sources.keys(), ...parents]))
    for (const { noteId, folder } of matches) {
      access?.requireArea('notes')
      access?.entryLabel(folder.labelSectionId)
      existing.set(noteId, folder)
    }
    // До 0019 единственного ребёнка могли перенести из заметки. Тогда
    // при миграции папки ещё не было, она нужна только при отмене переноса.
    const missing = [...parents].filter(id => !sources.has(id) && !existing.has(id))
    if (missing.length) {
      const rows = await tx.select().from(entries).where(and(inArray(entries.id, missing), access?.entryFilter()))
      for (const row of rows) {
        if (!activeNote(row)) continue
        external.add(row.id)
        sources.set(row.id, row)
      }
    }
  }

  const wrappers = new Map<string, string>()
  for (const [id, folder] of existing) wrappers.set(id, folder.id)
  for (const id of parents) {
    const row = sources.get(id)
    if (row && activeNote(row) && !wrappers.has(id)) wrappers.set(id, randomUUID())
  }
  if (!wrappers.size) return []

  const enclosing = (row: PlannerEntry) => row.parentId && (wrappers.get(row.parentId) ?? row.parentId)
  const paths = new Map<string, string | null>()
  const roots = new Set<string>()
  for (const [id, folderId] of wrappers) {
    const row = sources.get(id)
    if (!row || !activeNote(row)) continue
    paths.set(folderId, enclosing(row))
    if (row.parentId && !sources.has(row.parentId)) roots.add(enclosing(row)!)
  }
  if (roots.size) {
    const { rows } = await tx.execute<{ id: string, parent_id: string | null }>(sql`
      with recursive path as (
        select id, parent_id from app.entries where folder and id = any(${sql.param([...roots])}::uuid[])
        union
        select e.id, e.parent_id from app.entries e join path on e.id = path.parent_id where e.folder
      ) select * from path`)
    for (const row of rows) paths.set(row.id, row.parent_id)
  }

  const extra: Change[] = []
  const section = changes.find(c => 'area' in c.after && c.after.area === 'notes')?.parentId
    ?? (await tx.select({ id: sections.id }).from(sections).where(eq(sections.builtin, 'notes')))[0]!.id
  function record(before: PlannerEntry | null, after: PlannerEntry) {
    extra.push({ kind: 'entry', parentId: section, before, after: Object.assign(after, { setupStep: true }) })
  }
  const created: (typeof entries.$inferInsert)[] = []
  const origins: (typeof legacyNoteFolders.$inferInsert)[] = []
  const relocated: { old: PlannerEntry, placement: Partial<PlannerEntry> }[] = []
  const at = now.toISOString()
  for (const [noteId, id] of wrappers) {
    const row = sources.get(noteId)
    if (!row) continue
    const old = existing.get(noteId)
    const archived = !activeNote(row)
    const placement = archived ? { archived } : {
      archived, parentId: container(enclosing(row), paths), labelSectionId: row.labelSectionId,
    }
    if (old) {
      if (old.archived === archived && (archived || (old.parentId === placement.parentId
        && old.labelSectionId === placement.labelSectionId))) continue
      if (old.version !== 1) throw new EngineError('CONFLICT', 'Папка уже изменена. Старая отмена затронула бы её новое положение.')
      relocated.push({ old, placement })
    }
    else {
      created.push({ id, folder: true, area: 'notes', title: row.title.trim() || 'Без названия', ...placement,
        createdBy: access ? 'ai' : 'user', createdAt: at, updatedAt: at })
      if (legacy) origins.push({ noteId, folderId: id })
    }
  }
  if (created.length) {
    for (const row of await tx.insert(entries).values(created).returning()) record(null, row)
    if (origins.length) await tx.insert(legacyNoteFolders).values(origins)
  }
  // Старая папка может возвращаться в только что созданную родительскую.
  for (const { old, placement } of relocated) {
    const [saved] = await tx.update(entries).set({ ...placement, version: old.version + 1, updatedAt: at })
      .where(eq(entries.id, old.id)).returning()
    record(old, saved!)
  }

  const moves = []
  for (const row of sources.values()) {
    if (!activeNote(row)) continue
    const parentId = wrappers.get(row.id) ?? enclosing(row)
    if (parentId === row.parentId) continue
    if (external.has(row.id)) {
      const [saved] = await tx.update(entries).set({ parentId, version: row.version + 1, updatedAt: at })
        .where(eq(entries.id, row.id)).returning()
      record(row, saved!)
    }
    else {
      moves.push({ id: row.id, parent: parentId })
      row.parentId = parentId
    }
  }
  if (moves.length) await tx.execute(sql`
    update app.entries e set parent_id = m.parent
    from jsonb_to_recordset(${JSON.stringify(moves)}::jsonb) as m(id uuid, parent uuid)
    where e.id = m.id`)
  return extra
}
