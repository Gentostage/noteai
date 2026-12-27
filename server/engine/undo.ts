import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm'
import type { Tx } from '../db'
import { changeGroups, journal, messages, rules } from '../db/schema'
import type { Change } from '../db/schema'
import { changeCatalog } from './catalog'
import { restoreInput } from './convert-to-computed'
import { EngineError } from './errors'
import { checkEntryTree } from './entry-tree'
import { restoreEntry } from './entry-write'
import { validateComputedField } from './query'
import { writeEdge, writeRecord } from './records'
import { restoreRule } from './rules'
import { scopeViolation, setupRuleOwners, type ChatAccess } from './scope'
import { restoreWidget } from './widgets'

async function reverse(tx: Tx, change: Change, timeZone: string, expectedVersion?: number, access?: ChatAccess, now?: Date): Promise<Change> {
  const { kind, parentId, before, after } = change
  if (kind === 'entry') return restoreEntry(tx, change, expectedVersion, access, now)
  if (kind === 'rule') return restoreRule(tx, change, expectedVersion, access)
  if (kind === 'record' && 'values' in after) {
    const original = before && 'values' in before ? before : null
    const values = original && !after.deleted ? Object.fromEntries(Object.entries(original.values).filter(([id, value]) =>
      JSON.stringify(after.values[id]) !== JSON.stringify(value),
    )) : {}
    return writeRecord(tx, {
      collectionId: parentId!, recordId: after.id, expectedVersion, restore: after.deleted,
      deleted: !original, values,
    }, undefined, access)
  }
  if (kind === 'edge' && 'sourceId' in after) {
    return writeEdge(tx, parentId!, after.sourceId, after.targetId, !before, { id: after.id, expectedVersion })
  }
  if (kind === 'chart' || kind === 'widget' || kind === 'template') {
    return restoreWidget(tx, change, timeZone, expectedVersion, access)
  }
  if (kind === 'edge' || kind === 'record') throw new EngineError('DATABASE', 'Повреждён журнал изменений.')
  if (kind === 'field' && before && 'computed' in before && !before.computed && 'computed' in after && after.computed) {
    return restoreInput(tx, before, timeZone, expectedVersion, now)
  }
  if (kind === 'field' && before && 'computed' in before && 'computed' in after && (after.archived || before.computed)) {
    if (before.targetCollectionId) await access?.collection(before.targetCollectionId)
    if (before.computed) await validateComputedField(tx, before.collectionId, before.computed, access)
  }
  if (before && 'titleFieldId' in before && before.titleFieldId) {
    await access?.entity('field', before.titleFieldId)
  }
  if (before && 'excludeFromTotalsFieldId' in before && before.excludeFromTotalsFieldId) {
    await access?.entity('field', before.excludeFromTotalsFieldId)
  }
  const patch = before && 'name' in before
    ? {
        name: before.name, archived: before.archived,
        ...(kind === 'section' && 'position' in before ? {
          position: before.position, ...('hiddenOnHome' in before ? { hiddenOnHome: before.hiddenOnHome } : {}),
        } : {}),
        ...('titleFieldId' in before ? { titleFieldId: before.titleFieldId } : {}),
        ...('excludeFromTotalsFieldId' in before ? { excludeFromTotalsFieldId: before.excludeFromTotalsFieldId } : {}),
        ...('event' in before ? { event: before.event } : {}),
        ...('computed' in before && before.computed ? { computed: before.computed } : {}),
      }
    : { archived: true }
  return changeCatalog(tx, kind, after.id, patch, { expectedVersion, creation: !before }, access)
}

export type UndoTarget = { groupId: string } | { messageId?: string }

export async function authorizeUndoTarget(tx: Tx, target: UndoTarget, access: ChatAccess) {
  let messageId: string | null | undefined
  if ('groupId' in target) {
    const [group] = await tx.select({ messageId: changeGroups.messageId }).from(changeGroups).where(eq(changeGroups.id, target.groupId))
    messageId = group?.messageId
    if (!messageId) scopeViolation()
  }
  else messageId = target.messageId
  if (messageId) {
    const message = await access.message(messageId)
    if (message.replyTo) await access.message(message.replyTo)
  }
}

async function groupsToUndo(tx: Tx, target: UndoTarget, access?: ChatAccess) {
  if ('groupId' in target) {
    const [group] = await tx.select().from(changeGroups).where(eq(changeGroups.id, target.groupId))
    if (!group) throw new EngineError('NOT_FOUND', 'Группа изменений не найдена.', target)
    if (group.messageId) throw new EngineError('CONFLICT', 'Отмените сообщение целиком.', { messageId: group.messageId })
    if (group.undoOf) throw new EngineError('CONFLICT', 'Группа сама является отменой.', target)
    return [group]
  }
  let messageId = target.messageId
  if (!messageId) {
    const [last] = await tx.select({ id: messages.id }).from(messages)
      .innerJoin(changeGroups, eq(changeGroups.messageId, messages.id))
      .where(and(ne(messages.status, 'processing'), isNull(changeGroups.undoOf),
        access ? eq(messages.chatId, access.chatId) : undefined,
        sql`not exists (select 1 from app.change_groups u where u.undo_of = ${changeGroups.id})`))
      .orderBy(desc(changeGroups.position)).limit(1)
    messageId = last?.id
  }
  if (!messageId) throw new EngineError('NOT_FOUND', 'Нет изменений сообщений для отмены.')
  const message = access ? await access.message(messageId)
    : (await tx.select().from(messages).where(eq(messages.id, messageId)))[0]
  if (!message) throw new EngineError('NOT_FOUND', 'Сообщение не найдено.', { messageId })
  if (message.status === 'processing') throw new EngineError('CONFLICT', 'Дождитесь окончания обработки сообщения.')
  if (message.replyTo) await access?.message(message.replyTo)
  const groups = await tx.select().from(changeGroups).where(eq(changeGroups.messageId, message.replyTo ?? messageId))
    .orderBy(desc(changeGroups.position))
  if (!groups.length) throw new EngineError('NOT_FOUND', 'У сообщения нет изменений для отмены.', { messageId })
  if (groups.some(group => group.undoOf)) {
    throw new EngineError('CONFLICT', 'Сообщение само содержит отмену. Частичная отмена невозможна.', { messageId })
  }
  return groups
}

export async function reverseGroups(tx: Tx, target: UndoTarget, timeZone: string, access?: ChatAccess, now?: Date) {
  const groups = await groupsToUndo(tx, target, access)
  const sectionAccess = access?.sectionId ? access : undefined
  const batches: { changes: Change[], undoOf: string }[] = []
  const versions = new Map<string, number>()
  for (const { id } of groups) {
    const [undone] = await tx.select().from(changeGroups).where(eq(changeGroups.undoOf, id))
    if (undone) throw new EngineError('CONFLICT', 'Группа уже отменена.', { groupId: id })
    const entries = await tx.select().from(journal).where(eq(journal.groupId, id)).orderBy(desc(journal.position))
    const ordered = entries.toReversed()
    if (access?.sectionId === null) await access.checkSetup(ordered, true)
    const setupRules = setupRuleOwners(ordered)
    const setupSections = new Set(setupRules.values())
    const changes: Change[] = []
    for (const entry of entries) {
      await access?.changeOwner(entry, setupRules)
      // Между шагами одного сообщения могла пройти чужая правка. Внутри цепочки
      // сверяем исходные версии из журнала, поскольку отмена уже повысила текущую.
      const key = [entry.kind === 'chart' ? 'widget' : entry.kind, entry.kind === 'rule' ? null : entry.parentId, entry.after.id].join('/')
      const next = versions.get(key)
      if (next !== undefined && next !== entry.after.version) {
        throw new EngineError('CONFLICT', 'Между шагами сообщения объект изменён отдельно.', { id: entry.after.id })
      }
      if (entry.kind === 'section' && !entry.before && setupSections.has(entry.after.id)) {
        const [note] = await tx.select({ id: rules.id }).from(rules)
          .where(and(eq(rules.sectionId, entry.after.id), eq(rules.archived, false))).limit(1)
        if (note) throw new EngineError('CONFLICT', 'После создания раздела в его памяти появились записи.', { sectionId: entry.after.id })
      }
      const restored = await reverse(tx, entry, timeZone, next === undefined ? entry.after.version : undefined, sectionAccess, now)
      if ('setupStep' in entry.after) Object.assign(restored.after, { setupStep: true })
      changes.push(restored)
      versions.set(key, entry.before?.version ?? 0)
    }
    batches.push({ changes, undoOf: id })
  }
  await checkEntryTree(tx, batches.flatMap(batch => batch.changes), timeZone)
  return batches
}
