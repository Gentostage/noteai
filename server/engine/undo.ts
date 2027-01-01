import { isDeepStrictEqual } from 'node:util'
import { and, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm'
import type { ComputedField } from '../../shared/commands'
import type { ArithmeticOp } from '../../shared/fields'
import type { Tx } from '../db'
import { changeGroups, journal, messages, rules } from '../db/schema'
import type { Change, RecordSnapshot } from '../db/schema'
import { changeCatalog, checkVersion, getField } from './catalog'
import { restoreInput, setCalculation } from './convert-to-computed'
import { EngineError } from './errors'
import { checkEntryTree } from './entry-tree'
import { arrangeNoteFolders, legacyPlacement } from './entry-folders'
import { restoreEntry } from './entry-write'
import { restoreTag } from './tags'
import { restoreGoal } from './goals'
import { validateComputedField } from './query'
import { writeEdge, writeRecord } from './records'
import { restoreRule } from './rules'
import { isTableLayoutChange, scopeViolation, setupRuleOwners, type ChatAccess } from './scope'
import { restoreTableFilter } from './table-filters'
import { restoreWidget } from './widgets'

// Миграция 0015 меняет только каталог. Снимки в журнале сохраняют исходный формат.
function savedDefinition(value: ComputedField | { op: ArithmeticOp, leftFieldId: string, rightFieldId: string }): ComputedField {
  if (!('leftFieldId' in value)) return value
  return { op: value.op, left: { op: 'field', fieldId: value.leftFieldId }, right: { op: 'field', fieldId: value.rightFieldId } }
}

// Отмена более позднего события могла уже вернуть рассчитанные части, повысив
// версию. Принимаем только версию такой отмены, если вернулась вся строка
// и ни одной более поздней действующей правки не осталось.
async function estimateVersion(tx: Tx, snapshot: RecordSnapshot, position: number) {
  const [last] = await tx.select({ after: journal.after, undoOf: changeGroups.undoOf,
    active: sql<boolean>`bool_or(${changeGroups.undoOf} is null and not exists
      (select 1 from app.change_groups u where u.undo_of = ${changeGroups.id})) over ()`,
  }).from(journal).innerJoin(changeGroups, eq(changeGroups.id, journal.groupId))
    .where(and(eq(journal.kind, 'record'), sql`${journal.after}->>'id' = ${snapshot.id}`, gt(changeGroups.position, position)))
    .orderBy(desc(changeGroups.position), desc(journal.position)).limit(1)
  if (last?.undoOf && !last.active && 'values' in last.after && !last.after.deleted
    && isDeepStrictEqual(last.after.values, snapshot.values)) return last.after.version
  return snapshot.version
}

async function reverse(tx: Tx, change: Change, timeZone: string, expectedVersion?: number, access?: ChatAccess, now?: Date): Promise<Change | undefined> {
  const { kind, parentId, before, after } = change
  if (kind === 'goal') return restoreGoal(tx, change, expectedVersion, access)
  if (kind === 'table_filter') return restoreTableFilter(tx, change, expectedVersion)
  if (kind === 'entry') return restoreEntry(tx, change, expectedVersion, access, now)
  if (kind === 'tag') return restoreTag(tx, change, expectedVersion)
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
    return restoreWidget(tx, change, timeZone, expectedVersion, access, now)
  }
  if (isTableLayoutChange(change) && before && 'titleFieldId' in before) {
    return changeCatalog(tx, 'collection', after.id, { columns: before.columns ?? null }, { expectedVersion, creation: false })
  }
  if (kind === 'edge' || kind === 'record') throw new EngineError('DATABASE', 'Повреждён журнал изменений.')
  if (kind === 'field' && before && 'computed' in before && !before.computed && 'computed' in after && after.computed) {
    if (after.formulaChange && !after.formulaChange.seedMarkers) {
      // Замена меняет только метаданные. Все введённые значения остаются в исходной колонке.
      const current = await getField(tx, before.id)
      checkVersion(current, expectedVersion)
      return setCalculation(tx, current, null, before.aggregates)
    }
    return restoreInput(tx, before, timeZone, expectedVersion, now)
  }
  if (kind === 'field' && before && 'computed' in before && 'computed' in after && (after.archived || before.computed)) {
    if (before.targetCollectionId) await access?.collection(before.targetCollectionId)
    if (before.computed) await validateComputedField(tx, before.collectionId, savedDefinition(before.computed), access, before.id)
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
        ...(kind === 'option' && 'color' in before && before.color ? { color: before.color } : {}),
        ...('required' in before ? { required: before.required } : {}),
        ...('inside' in before ? { inside: before.inside } : {}),
        ...('excludeFromTotalsFieldId' in before ? { excludeFromTotalsFieldId: before.excludeFromTotalsFieldId } : {}),
        ...('event' in before ? { event: before.event } : {}),
        ...('computed' in before && before.computed ? { computed: savedDefinition(before.computed) } : {}),
      }
    : { archived: true }
  return changeCatalog(tx, kind, after.id, patch, { expectedVersion, creation: !before }, access)
}

export type UndoTarget = { groupId: string } | { messageId?: string }

export async function authorizeAgentUndo(tx: Tx, target: UndoTarget, keyId: string) {
  if (!('groupId' in target)) scopeViolation()
  const [own] = await tx.select({ id: changeGroups.id }).from(changeGroups)
    .where(and(eq(changeGroups.id, target.groupId), eq(changeGroups.agentKeyId, keyId)))
  if (!own) throw new EngineError('SCOPE_VIOLATION', 'Агент может отменить только правку своего ключа.')
}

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
  for (const { id, position, agentKeyId } of groups) {
    const [undone] = await tx.select().from(changeGroups).where(eq(changeGroups.undoOf, id))
    if (undone) throw new EngineError('CONFLICT', 'Группа уже отменена.', { groupId: id })
    const entries = await tx.select().from(journal).where(eq(journal.groupId, id)).orderBy(desc(journal.position))
    const ordered = entries.toReversed()
    if (access?.sectionId === null) await access.checkSetup(ordered, true)
    const setupRules = setupRuleOwners(ordered)
    const setupSections = new Set(setupRules.values())
    const changes: Change[] = []
    const legacy: Change[] = []
    for (const entry of entries) {
      await access?.changeOwner(entry, setupRules)
      // Между шагами одного сообщения могла пройти чужая правка. Внутри цепочки
      // сверяем исходные версии из журнала, поскольку отмена уже повысила текущую.
      const owner = entry.kind === 'rule' || entry.kind === 'entry' ? null : entry.parentId
      const key = [entry.kind === 'chart' ? 'widget' : entry.kind, owner, entry.after.id].join('/')
      const next = versions.get(key)
      if (next !== undefined && next !== entry.after.version) {
        throw new EngineError('CONFLICT', 'Между шагами сообщения объект изменён отдельно.', { id: entry.after.id })
      }
      if (entry.kind === 'section' && !entry.before && (agentKeyId || setupSections.has(entry.after.id))) {
        const [note] = await tx.select({ id: rules.id }).from(rules)
          .where(and(eq(rules.sectionId, entry.after.id), eq(rules.archived, false))).limit(1)
        if (note) throw new EngineError('CONFLICT', 'После создания раздела в его памяти появились записи.', { sectionId: entry.after.id })
      }
      let expected = next === undefined ? entry.after.version : undefined
      if (expected !== undefined && 'estimateRefresh' in entry.after && entry.after.estimateRefresh) {
        expected = await estimateVersion(tx, entry.after, position)
      }
      const restored = await reverse(tx, entry, timeZone, expected, sectionAccess, now)
      if (!restored) continue
      if (legacyPlacement(entry)) legacy.push(restored)
      if ('setupStep' in entry.after) Object.assign(restored.after, { setupStep: true })
      changes.push(restored)
      versions.set(key, entry.before?.version ?? 0)
    }
    if (legacy.length) changes.push(...await arrangeNoteFolders(tx, legacy, now ?? new Date(), sectionAccess, true))
    batches.push({ changes, undoOf: id })
  }
  await checkEntryTree(tx, batches.flatMap(batch => batch.changes), timeZone)
  return batches
}
