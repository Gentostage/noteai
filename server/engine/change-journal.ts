import { eq } from 'drizzle-orm'
import type { Tx } from '../db'
import { catalogState, changeGroups, journal, type Change } from '../db/schema'
import type { AgentScope } from './agent-access'
import { operationResult, type Operation, type OperationChanges } from './change-operation'
import { EngineError } from './errors'
import { isOptionColorChange, isTableLayoutChange, scopeViolation, setupRuleOwners, type ChatAccess } from './scope'

type ChangeRequest = { clientId: string, source: string, messageId?: string, agent?: AgentScope['key'] }

export function journalClientId(operation: Operation, { requestId, messageId, access, agent }: {
  requestId: string, messageId?: string, access?: ChatAccess, agent?: AgentScope['key'],
}) {
  if (agent) return `agent:${agent.id}:${requestId}`
  const scopedId = access && !messageId ? `scope:${access.chatId}:${requestId}` : requestId
  if ('ruleSuggestionId' in operation) return `rule-suggestion:${operation.ruleSuggestionId}:${requestId}`
  if ('recordBatch' in operation) return `records:${scopedId}`
  if ('note' in operation) return `notes:${scopedId}`
  if ('entries' in operation) return `entries:${scopedId}`
  return scopedId
}

export async function previousOperationResult(tx: Tx, operation: Operation, { clientId, source, messageId, agent }: ChangeRequest, access?: ChatAccess) {
  const [previous] = await tx.select().from(changeGroups).where(eq(changeGroups.clientId, clientId))
  if (!previous) return
  if (previous.agentKeyId !== (agent?.id ?? null)) scopeViolation()
  if (access && previous.messageId !== (messageId ?? null)) scopeViolation()
  if (previous.source !== source || previous.messageId !== (messageId ?? null)
    || Boolean(previous.undoOf) !== ('undo' in operation)
    || ('undo' in operation && 'groupId' in operation.undo && operation.undo.groupId !== previous.undoOf)) {
    throw new EngineError('CONFLICT', 'Этот clientId уже использован для другого сообщения.', { clientId })
  }
  const entries = await tx.select().from(journal).where(eq(journal.groupId, previous.id)).orderBy(journal.position)
  if (entries.length && entries.some(({ kind, after }) => kind === 'record' && 'recordBatch' in after && after.recordBatch)
    !== ('recordBatch' in operation)) {
    throw new EngineError('CONFLICT', 'Этот clientId уже использован для другой операции.')
  }
  if (access && entries.some(e => e.before && 'conversion' in e.before)) scopeViolation()
  if (access) await authorizePreviousChanges(tx, operation, previous, entries, access)
  return { groupId: entries.length ? previous.id : '', schemaVersion: previous.schemaVersion, refs: previous.refs, ...operationResult(entries, operation) }
}

async function authorizePreviousChanges(tx: Tx, operation: Operation, { refs, undoOf }: Pick<typeof changeGroups.$inferSelect, 'refs' | 'undoOf'>,
  entries: Change[], access: ChatAccess) {
  const refIds = new Set(Object.values(refs))
  let setupRules: ReadonlyMap<string, string> | undefined
  if (access.sectionId === null) {
    if ('commands' in operation && operation.commands.some(command => command.op === 'setInside')) scopeViolation()
    if ('commands' in operation) setupRules = setupRuleOwners(entries)
    else if ('undo' in operation && undoOf) {
      const original = await tx.select().from(journal).where(eq(journal.groupId, undoOf)).orderBy(journal.position)
      setupRules = setupRuleOwners(original)
    }
  }
  if ('commands' in operation) {
    const resolve = (id: string) => id.startsWith('$') ? refs[id.slice(1)] ?? scopeViolation() : id.toLowerCase()
    for (const command of operation.commands) {
      if (command.op === 'setColumns') {
        await access.collection(resolve(command.collectionId))
        for (const { fieldId } of command.columns) await access.field(resolve(fieldId), 'columns[].fieldId')
      }
      if (command.op === 'setOptionColor') await access.entity('option', resolve(command.optionId))
    }
  }
  for (const entry of entries) {
    if (entry.kind === 'entry' || entry.kind === 'tag' || entry.kind === 'goal' || entry.kind === 'table_filter'
      || isTableLayoutChange(entry) || isOptionColorChange(entry)) await access.changeOwner(entry, undefined, entries)
    else if (entry.kind === 'rule') {
      if (!('ruleSuggestionId' in operation)) await access.changeOwner(entry, setupRules)
    }
    else if (access.sectionId && (refIds.has(entry.after.id) || entry.kind === 'widget' || 'allocation' in entry.after || entry.after.goalResults
      || 'inferredRoles' in entry.after || 'formulaChange' in entry.after
      || (entry.kind === 'field' && [entry.before, entry.after].some(snapshot => snapshot && 'inside' in snapshot && snapshot.inside))
      || ('event' in entry.after && entry.after.event?.obligation?.objectFieldId))) {
      await access.changeOwner(entry)
    }
  }
}

export async function recordOperation(tx: Tx, { refs, batches }: OperationChanges, {
  clientId, source, messageId, agent, currentVersion, rememberEmpty,
}: ChangeRequest & {
  currentVersion: number, rememberEmpty: boolean,
}) {
  const affectsSchema = batches.some(b => b.changes.some(c => !['record', 'edge', 'chart', 'rule', 'widget', 'template', 'entry', 'tag', 'goal'].includes(c.kind)))
  const schemaVersion = affectsSchema ? currentVersion + 1 : currentVersion
  if (affectsSchema) await tx.update(catalogState).set({ version: schemaVersion }).where(eq(catalogState.id, 1))
  let groupId = ''
  for (const batch of batches) {
    if (!batch.changes.length) continue
    const [group] = await tx.insert(changeGroups).values({
      clientId: groupId ? `undo:${groupId}:${batch.undoOf}` : clientId,
      source, messageId, agentKeyId: agent?.id, agentName: agent?.name, schemaVersion, refs, undoOf: batch.undoOf,
    }).returning()
    groupId ||= group!.id
    for (let start = 0; start < batch.changes.length; start += 1000) {
      await tx.insert(journal).values(batch.changes.slice(start, start + 1000)
        .map((change, i) => ({ ...change, groupId: group!.id, position: start + i })))
    }
  }
  // Квитанция без строк журнала не показывается как правка. Иначе повтор
  // пустого плана после чужих изменений мог бы изменить данные.
  if ((agent || rememberEmpty) && !groupId) {
    await tx.insert(changeGroups).values({
      clientId, source, agentKeyId: agent?.id, agentName: agent?.name, schemaVersion, refs,
    })
  }
  return { groupId, schemaVersion }
}
