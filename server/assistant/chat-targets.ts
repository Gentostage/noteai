import { eq, inArray, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { Pool } from 'pg'
import type { ChatScope, ChatTarget, StoredChatTarget } from '../../shared/chat'
import { maxChatTargetLabel, maxChatTargets } from '../../shared/chat'
import { entryPreview } from '../../shared/entry-links'
import { entryTitle } from '../../shared/planner'
import { withTransaction, type Tx } from '../db'
import { collections, entries, sections } from '../db/schema'
import { activeEntry } from '../engine/entry-read'
import { chatAccess, isScopeViolation } from '../engine/scope'
import { readHelpContent } from '../help/content'
import { modelTargets, type ModelTarget } from './provider'

type Reference = Pick<StoredChatTarget, 'id' | 'kind'>
type Lookup = Map<string, ChatTarget | null>

function targetKey({ kind, id }: Reference) {
  return kind + '/' + id.toLowerCase()
}

function label(text: string) {
  return text.slice(0, maxChatTargetLabel).toWellFormed()
}

// Пропавшая цель сохраняет старую подпись. Если запись сменила область или
// метку, в чате больше нельзя показывать даже сведения о цели.
async function lookupTargets(tx: Tx, scope: ChatScope, refs: Reference[], now: Date): Promise<Lookup | undefined> {
  const access = await chatAccess(tx, scope).catch(error => {
    if (!isScopeViolation(error)) throw error
  })
  if (!access) return
  const found: Lookup = new Map()
  const ids = (kind: Reference['kind']) => [...new Set(refs.filter(ref => ref.kind === kind).map(ref => ref.id))]
  const slugs = new Set(ids('help'))
  if (slugs.size) {
    for (const { slug, title } of readHelpContent().articles) {
      if (slugs.has(slug)) found.set('help/' + slug, { kind: 'help', id: slug, label: label(title) })
    }
  }
  if (ids('roadmap').includes('roadmap')) found.set('roadmap/roadmap', { kind: 'roadmap', id: 'roadmap', label: 'Карта' })
  const entryIds = ids('entry')
  if (entryIds.length) {
    const owner = alias(sections, 'entry_section')
    const visible = access.entryFilter() ?? sql`true`
    const navigable = sql`not ${entries.folder} or (${entries.area} = 'boards' and ${entries.parentId} is null)`
    const active = sql<boolean>`(${navigable}) and not ${owner.archived} and (${activeEntry(entries, now.toISOString())})`
    const rows = await tx.select({
      id: entries.id, area: entries.area, sectionId: owner.id, title: entries.title, active,
      visible: sql<boolean>`coalesce(${visible}, false)`,
      preview: sql<string>`case when (${visible}) and ${active} and ${entries.title} = '' then left(${entries.body}, 520) else '' end`.mapWith(entryPreview),
    }).from(entries).innerJoin(owner, eq(owner.builtin, entries.area)).where(inArray(entries.id, entryIds))
    for (const { id, area, sectionId, title, preview, visible, active } of rows) {
      if (!visible) found.set('entry/' + id, null)
      else if (active) found.set('entry/' + id, { kind: 'entry', id, sectionId, area, label: label(entryTitle({ title, preview })) })
    }
  }
  const sectionIds = ids('section')
  if (sectionIds.length) {
    const rows = await tx.select({ id: sections.id, name: sections.name, archived: sections.archived })
      .from(sections).where(inArray(sections.id, sectionIds))
    for (const { id, name, archived } of rows) {
      if (access.sectionId && access.sectionId !== id) found.set('section/' + id, null)
      else if (!archived) found.set('section/' + id, { kind: 'section', id, label: label(name) })
    }
  }
  const collectionIds = ids('collection')
  if (collectionIds.length) {
    const rows = await tx.select({
      id: collections.id, name: collections.name, sectionId: collections.sectionId,
      active: sql<boolean>`not ${collections.archived} and not ${sections.archived} and ${sections.builtin} is null`,
    }).from(collections).innerJoin(sections, eq(sections.id, collections.sectionId)).where(inArray(collections.id, collectionIds))
    for (const { id, name, sectionId, active } of rows) {
      if (access.sectionId && access.sectionId !== sectionId) found.set('collection/' + id, null)
      else if (active) found.set('collection/' + id, { kind: 'collection', id, sectionId, label: label(name) })
    }
  }
  return found
}

export async function targetsForReply(tx: Tx, scope: ChatScope, input: unknown, changedEntries: string[], now: Date) {
  const requested = modelTargets(input)
  const candidates = new Map(requested.map(ref => [targetKey(ref), ref]))
  for (const id of changedEntries) {
    const ref: ModelTarget = { kind: 'entry', id, open: false }
    if (!candidates.has(targetKey(ref))) candidates.set(targetKey(ref), ref)
  }
  const refs = [...candidates.values()]
  if (!refs.length) return { stored: [] }
  const found = await lookupTargets(tx, scope, refs, now)
  const available = refs.flatMap(ref => found?.get(targetKey(ref)) ?? []).slice(0, maxChatTargets)
  const candidate = available.length === 1 ? available[0] : undefined
  const target = candidate && requested[0]?.open && targetKey(candidate) === targetKey(requested[0])
    ? { ...candidate, open: true } : undefined
  const stored: StoredChatTarget[] = available.map(({ kind, id, label }) => ({ kind, id, label, ...(target && { open: true }) }))
  return { stored, target }
}

export async function targetsForHistory(
  pool: Pool, scope: ChatScope, rows: { id: string, targets: StoredChatTarget[] }[], now = new Date(),
) {
  const result = new Map<string, ChatTarget[]>()
  const refs = rows.flatMap(row => row.targets)
  if (!refs.length) return result
  const found = await withTransaction(pool, tx => lookupTargets(tx, scope, refs, now), 'read')
  if (!found) return result
  for (const { id, targets } of rows) {
    const visible = targets.flatMap((stored): ChatTarget[] => {
      const current = found.get(targetKey(stored))
      if (current === null) return []
      if (!current) return [{ kind: stored.kind, id: stored.id, label: stored.label, unavailable: true }]
      return [{ ...current, ...(current.label !== stored.label && { originalLabel: stored.label }) }]
    })
    if (visible.length) result.set(id, visible)
  }
  return result
}
