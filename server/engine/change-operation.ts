import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { z } from 'zod'
import type { ChartWrite } from '../../shared/charts'
import type { Plan } from '../../shared/commands'
import type { RecordBatch } from '../../shared/record-batch'
import type { ExpectedParts } from '../../shared/record-parts'
import type { DataChange } from '../../shared/live'
import type { EntryCommand, NotebookRestoreCommand } from '../../shared/planner'
import type { ruleSchema } from '../../shared/rules'
import type { WidgetPlan } from '../../shared/widgets'
import type { Tx } from '../db'
import { fields, journal, type Change } from '../db/schema'
import { isAgent, type ToolScope } from './agent-access'
import { writeChart } from './charts'
import { writeEntries } from './entry-write'
import { EngineError } from './errors'
import { finishEvents } from './event-data'
import { goalFeedback, planGoalFeedback } from './goal-query'
import { describeChange } from './live'
import { saveEdit, type NoteWrite } from './note-edits'
import { writeRecordBatch } from './record-batch'
import { planWithParts } from './record-parts'
import { finishRequiredFields } from './required-fields'
import { writeAcceptedRule, writeNote, writeRule } from './rules'
import { runCommands } from './run-commands'
import { scopeViolation, type ChatAccess } from './scope'
import { reverseGroups, type UndoTarget } from './undo'
import { setupOverview, writeWidgets } from './widgets'

export type VerifyPlan = (tx: Tx, phase: 'before' | 'after', changes: Change[]) => Promise<void>
type EditOperation = { note: NoteWrite, editId?: string, append?: boolean }
  | { entries: EntryCommand[] | [NotebookRestoreCommand], editId?: string, windowId?: string, photoNames?: string[] }
export type Operation = { commands: Plan, buildOverview?: boolean, verify?: VerifyPlan, expectedParts?: ExpectedParts } | { chart: ChartWrite } | { widgets: WidgetPlan }
  | { recordBatch: RecordBatch }
  | { undo: UndoTarget } | { rule: z.infer<typeof ruleSchema> } | { ruleSuggestionId: string } | EditOperation

export type OperationChanges = { refs: Record<string, string>, batches: { changes: Change[], undoOf?: string }[] }

export async function saveOperationEdit(tx: Tx, operation: EditOperation, editId: string, { timeZone, now, ...edit }: {
  requestId: string, source: string, schemaVersion: number, expectedSchemaVersion?: number, timeZone: string, now: Date,
}) {
  let notice: DataChange | undefined
  if ('note' in operation) {
    const result = await saveEdit(tx, 'rule', 'id' in operation.note ? operation.note : {}, editId, edit, async () => {
      const change = await writeNote(tx, operation.note)
      notice = describeChange([change])
      return change
    })
    return { result, notice }
  }
  const first = operation.entries[0]!
  const saved = await saveEdit(tx, 'entry', 'id' in first ? first : {}, editId, { ...edit, windowId: operation.windowId }, async () => {
    const { changes } = await writeEntries(tx, operation.entries, { timeZone, now })
    notice = describeChange(changes)
    return changes
  })
  return { result: { ...saved, entries: [saved.note] }, notice }
}

type OperationContext = {
  timeZone: string, now: Date, scope?: ToolScope, access?: ChatAccess, messageId?: string, retryGroupIds?: string[],
}

export async function executeOperation(tx: Tx, operation: Operation, context: OperationContext): Promise<OperationChanges> {
  const { timeZone, now, access, messageId, scope } = context
  if ('undo' in operation) {
    const batches = await reverseGroups(tx, operation.undo, timeZone, access, now)
    await finishEvents(tx, batches.map(b => b.changes), timeZone, now, access, batches.some(b => b.recordBatch))
    await finishRequiredFields(tx, batches.flatMap(b => b.changes))
    return { refs: {}, batches }
  }
  if ('rule' in operation || 'ruleSuggestionId' in operation) {
    if ('ruleSuggestionId' in operation && (!messageId || !access)) scopeViolation()
    const change = 'rule' in operation ? await writeRule(tx, operation.rule, access)
      : await writeAcceptedRule(tx, operation.ruleSuggestionId, messageId!, access!)
    return { refs: { rule: change.after.id }, batches: [{ changes: [change] }] }
  }
  if ('note' in operation) {
    const change = await writeNote(tx, operation.note, access, operation.append)
    return { refs: { rule: change.after.id }, batches: [{ changes: [change] }] }
  }
  if ('entries' in operation) {
    const plan = await writeEntries(tx, operation.entries, { timeZone, now, agent: isAgent(scope), photoNames: operation.photoNames }, access)
    return { refs: plan.refs, batches: [plan] }
  }
  if ('chart' in operation) {
    const change = await writeChart(tx, operation.chart, timeZone, access)
    return { refs: { chart: change.after.id }, batches: [{ changes: [change] }] }
  }
  if ('widgets' in operation) {
    const plan = await writeWidgets(tx, operation.widgets, timeZone, access, now)
    return { refs: plan.refs, batches: [plan] }
  }
  if ('recordBatch' in operation) {
    const feedback = await goalFeedback(tx, [operation.recordBatch.collectionId], timeZone, now)
    const plan = await writeRecordBatch(tx, operation.recordBatch, timeZone, now)
    await finishEvents(tx, [plan.changes], timeZone, now, undefined, true)
    await finishRequiredFields(tx, plan.changes)
    await feedback?.(plan.changes)
    return { refs: plan.refs, batches: [plan] }
  }
  await operation.verify?.(tx, 'before', [])
  const commands = operation.expectedParts ? await planWithParts(tx, operation.commands, operation.expectedParts) : operation.commands
  const feedback = await planGoalFeedback(tx, commands, timeZone, now, scope)
  const plan = await runCommands(tx, commands, timeZone, now, access)
  await operation.verify?.(tx, 'after', plan.changes)
  if (context.retryGroupIds?.length) await preventDuplicateRows(tx, plan.changes, context.retryGroupIds)
  await setupOverview(tx, plan.changes, timeZone, !!operation.buildOverview, access)
  await feedback?.(plan.changes)
  return { refs: plan.refs, batches: [plan] }
}

// В следующем плане того же хода или при повторе модель может снова включить уже внесённую запись.
// Сравниваем уже разобранные значения, в том числе разрешённые локальные ссылки.
async function preventDuplicateRows(tx: Tx, changes: Change[], previous: string[]) {
  const created = changes.filter(c => c.kind === 'record' && !c.before)
  if (!created.length) return
  const tableIds = [...new Set(created.flatMap(c => c.parentId ? [c.parentId] : []))]
  const decimals = await tx.select({ id: fields.id }).from(fields)
    .where(and(inArray(fields.collectionId, tableIds), eq(fields.type, 'decimal')))
  const decimalIds = new Set(decimals.map(f => f.id))
  // PostgreSQL отдаёт numeric строкой с исходным масштабом. Убираем только
  // дробные нули чисел, сохраняя различие текстовых значений «12» и «12.00».
  function numberKey(value: string) {
    return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value
  }
  function rowKey(change: Pick<Change, 'parentId' | 'after'>) {
    if (!('values' in change.after)) return
    const values = Object.entries(change.after.values).filter(([, value]) => value !== null)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, value]) => {
        if (value && typeof value === 'object') return [id, value.currency, numberKey(value.amount)]
        return [id, typeof value === 'string' && decimalIds.has(id) ? numberKey(value) : value]
      })
    return JSON.stringify([change.parentId, values])
  }
  const rows = await tx.select({ parentId: journal.parentId, after: journal.after }).from(journal)
    .where(and(inArray(journal.groupId, previous), eq(journal.kind, 'record'), isNull(journal.before)))
  const known = new Set(rows.map(rowKey))
  if (created.some(c => known.has(rowKey(c)))) {
    throw new EngineError('CONFLICT', 'Такая запись уже добавлена в этом ходе. Перечитайте записи и примените только оставшиеся изменения.')
  }
}

// Итог возвращается также при повторе clientId, даже если позже записи изменились.
export function operationResult(changes: Pick<Change, 'kind' | 'after'>[], operation: Operation) {
  if ('entries' in operation && changes.some(c => c.kind !== 'entry' && c.kind !== 'tag')) {
    throw new EngineError('CONFLICT', 'Этот clientId уже использован для другой операции.')
  }
  const allocations = changes.flatMap(({ after }) => 'values' in after && after.allocation ? [after.allocation] : [])
  const goals = changes.flatMap(({ after }) => after.goalResults ?? [])
  const formulaChanges = changes.flatMap(({ after }) => 'formulaChange' in after && after.formulaChange ? [after.formulaChange] : [])
  const inferredRoles = changes.flatMap(({ after }) => 'inferredRoles' in after && after.inferredRoles
    ? [{ collectionId: after.id, ...after.inferredRoles }] : [])
  const deadlines = changes.flatMap(({ after }) => 'event' in after && after.event?.obligation?.objectFieldId
    ? [{ collectionId: after.id, ...after.event.obligation }] : [])
  let note: { id: string, version: number } | undefined
  if ('note' in operation) {
    const [entry] = changes
    if (changes.length !== 1 || entry?.kind !== 'rule' || ('id' in operation.note && operation.note.id !== entry.after.id)) {
      throw new EngineError('CONFLICT', 'Этот clientId уже использован для другой операции.')
    }
    note = { id: entry.after.id, version: entry.after.version }
  }
  return {
    ...(allocations.length ? { allocations } : {}),
    ...(goals.length ? { goals } : {}),
    ...(formulaChanges.length ? { formulaChanges } : {}),
    ...(inferredRoles.length ? { inferredRoles } : {}),
    ...(deadlines.length ? { deadlines } : {}),
    ...(note ? { note } : {}),
    ...('entries' in operation ? { entries: changes.flatMap(({ kind, after }) =>
      kind !== 'entry' || 'setupStep' in after ? [] : [{ id: after.id, version: after.version }]) } : {}),
  }
}
