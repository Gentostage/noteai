import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import { removeChartSchema, saveChartSchema } from '../../shared/charts'
import { manualPlanSchema, messageSchema, planSchema, type Message, type Plan } from '../../shared/commands'
import type { DataChange } from '../../shared/live'
import { recordBatchSchema } from '../../shared/record-batch'
import type { ExpectedParts } from '../../shared/record-parts'
import { noteWriteSchema } from '../../shared/notes'
import { isNoteAction, manualEntryCommandsSchema, type EntryResult } from '../../shared/planner'
import { ruleSchema } from '../../shared/rules'
import { widgetPlanSchema } from '../../shared/widgets'
import { withTransaction } from '../db'
import { messageFiles } from '../db/schema'
import { isAgent, type ToolScope } from './agent-access'
import { journalClientId, previousOperationResult, recordOperation } from './change-journal'
import { executeOperation, operationResult, saveOperationEdit, type Operation, type VerifyPlan } from './change-operation'
import { EngineError, parse } from './errors'
import { describeChange } from './live'
import { chatAccess, scopeViolation } from './scope'
import { authorizeAgentUndo, authorizeUndoTarget } from './undo'

export { listNotes, listRules, readNote } from './rules'
export { findEntries, readEntry, readNotebookPage, readNotebookTree } from './entry-read'
export { readTags } from './tags'
export { readBoard, readBoards } from './boards'
export { readNotebookVersion, readNotebookVersions } from './entry-versions'
export { findEntryLinks, savedEntryLinks } from './entry-links'
export { clearExpiredEntries } from './entry-life'
export { plannerCalendar } from './planner-calendar'
export { plannerTasks } from './planner-tasks'
export { readReminders, respondToReminders } from './reminders'
export { upcoming } from './upcoming'
export { listGoals, readGoal } from './goal-query'
export { periodSummary } from './period-summary'
export { readHome, readHomeWidgets, homeReader } from './home'
export { calculate } from './calculate'
export { listCharts } from './charts'
export { describeCatalog } from './catalog'
export { EngineError } from './errors'
export { runQuery } from './query'
export { readRecordSelection } from './record-batch'
export { readRecordParts } from './record-parts'
export { listWidgets, listWidgetTemplates, previewWidget, readOverview } from './widget-views'

export type ChangeContext = Message & {
  pool: Pool, messageId?: string, timeZone?: string, now?: Date, scope?: ToolScope, retryGroupIds?: string[],
  onCommit?: (change: DataChange) => void,
}

type Applied = { groupId: string, schemaVersion: number, refs: Record<string, string> } & ReturnType<typeof operationResult>

async function apply(context: ChangeContext, operation: Operation): Promise<Applied> {
  const { pool, messageId, timeZone = 'UTC', now = new Date(), scope } = context
  const { clientId: requestId, source, expectedSchemaVersion } = parse(messageSchema, {
    clientId: context.clientId, source: context.source, expectedSchemaVersion: context.expectedSchemaVersion,
  })
  let notice: DataChange | undefined
  const result = await withTransaction(pool, async (tx, currentVersion) => {
    const access = await chatAccess(tx, scope)
    const agent = isAgent(scope) ? scope.key : undefined
    if (agent) {
      if (agent.access !== 'write' || messageId || 'ruleSuggestionId' in operation || 'rule' in operation
        || ('editId' in operation && operation.editId) || ('entries' in operation && operation.photoNames)) scopeViolation()
      if ('undo' in operation) await authorizeAgentUndo(tx, operation.undo, agent.id)
    }
    if (scope && 'commands' in operation) {
      for (const command of operation.commands) {
        if (command.op === 'convertField' || command.op === 'saveTableFilter' || command.op === 'archiveTableFilter'
          || (command.op === 'setColumns' && (!agent && !access?.sectionId || command.columns.some(column => column.width !== undefined)))
          || (command.op === 'setOptionColor' && !agent && !access?.sectionId)) scopeViolation()
      }
    }
    if (messageId) await access?.message(messageId)
    if (access && messageId && ('undo' in operation || ('commands' in operation && !operation.verify))) {
      const [photo] = await tx.select({ id: messageFiles.fileId }).from(messageFiles)
        .where(eq(messageFiles.messageId, messageId)).limit(1)
      if (photo) throw new EngineError('VALIDATION', 'Изменения по фото нужно подтвердить на карточке.')
    }
    if ('editId' in operation && operation.editId) {
      const edited = await saveOperationEdit(tx, operation, operation.editId, {
        requestId, source, schemaVersion: currentVersion, expectedSchemaVersion, timeZone, now,
      })
      notice = edited.notice
      return edited.result
    }
    if (access && 'undo' in operation) await authorizeUndoTarget(tx, operation.undo, access)
    const clientId = journalClientId(operation, { requestId, messageId, access, agent })
    const request = { clientId, source, messageId, agent }
    const previous = await previousOperationResult(tx, operation, request, access)
    if (previous) return previous
    if (isAgent(scope) && scope.quotaError) throw scope.quotaError
    if (agent && 'chart' in operation && operation.chart.chartId && !operation.chart.expectedVersion) {
      throw new EngineError('VALIDATION', 'Укажите expectedVersion графика из listCharts.', {}, 'expectedVersion, обязательный параметр')
    }
    if (agent && 'commands' in operation) {
      for (const command of operation.commands) {
        if ('recordId' in command && !command.recordId.startsWith('$') && !command.expectedVersion) {
          throw new EngineError('VALIDATION', 'Укажите expectedVersion записи из runQuery.', {}, 'commands[].expectedVersion, обязательный параметр')
        }
      }
    }
    if (expectedSchemaVersion !== undefined && expectedSchemaVersion !== currentVersion) {
      throw new EngineError('CONFLICT', 'Схема изменилась. Перечитайте каталог перед применением плана.', {
        expected: expectedSchemaVersion, actual: currentVersion,
      })
    }
    const executed = await executeOperation(tx, operation, {
      timeZone, now, scope, access, messageId, retryGroupIds: context.retryGroupIds,
    })
    const rememberEmpty = 'recordBatch' in operation || (!scope && !messageId && 'commands' in operation
      && operation.commands.some(({ op }) => ['setColumns', 'setOptionColor', 'saveTableFilter', 'archiveTableFilter'].includes(op)))
    const receipt = await recordOperation(tx, executed, { ...request, currentVersion, rememberEmpty })
    const changes = executed.batches.flatMap(b => b.changes)
    if (changes.length) notice = describeChange(changes, {
      affectsChat: 'undo' in operation && 'messageId' in operation.undo, byMessage: !!messageId,
    })
    return { ...receipt, refs: executed.refs, ...operationResult(changes, operation) }
  }, 'write', scope)
  // Только после COMMIT. При повторе запроса квитанция не порождает новое событие.
  if (notice) context.onCommit?.(notice)
  return result
}

export async function applyPlan(commands: unknown, context: ChangeContext & {
  buildOverview?: boolean, expectedParts?: ExpectedParts,
}, verify?: VerifyPlan) {
  const { buildOverview, expectedParts } = context
  if (expectedParts && context.scope) scopeViolation()
  const schema = context.scope || context.messageId ? planSchema : manualPlanSchema
  return apply(context, { commands: parse<Plan>(schema, commands), buildOverview, expectedParts, verify })
}

export async function changeRecords(input: unknown, context: ChangeContext) {
  if (context.scope || context.messageId) scopeViolation()
  return apply(context, { recordBatch: parse(recordBatchSchema, input) })
}

export async function changeWidgets(commands: unknown, context: ChangeContext) {
  return apply(context, { widgets: parse(widgetPlanSchema, commands) })
}

export async function changeEntries(input: unknown, context: ChangeContext & { editId?: string, windowId?: string, photoNames?: string[] }): Promise<EntryResult> {
  const entries = parse(manualEntryCommandsSchema(input), input)
  const editId = parse(z.uuid().toLowerCase().optional(), context.editId)
  const first = entries[0]!
  if (isNoteAction(first) && (editId || context.scope || context.messageId)) scopeViolation()
  if ('restoreVersion' in first && (editId || context.scope || context.messageId)) {
    throw new EngineError('VALIDATION', 'Возврат версии доступен только отдельной ручной правкой.')
  }
  if (editId && (context.scope || context.messageId || entries.length !== 1
    || 'important' in first || 'addTags' in first || 'removeTags' in first || 'dueDate' in first || 'color' in first
    || (first.op !== 'create' && !(first.op === 'update' && first.expectedVersion)))) {
    throw new EngineError('VALIDATION', 'Автосохранение доступно только для одной ручной правки с версией или новой записи.')
  }
  const windowId = parse(z.uuid().toLowerCase().optional(), context.windowId)
  const result = await apply(context, { entries, editId, windowId, photoNames: context.photoNames })
  return { groupId: result.groupId, refs: result.refs, entries: result.entries! }
}

export async function undoGroup(groupId: string, context: ChangeContext) {
  return apply(context, { undo: { groupId: parse(z.uuid().toLowerCase(), groupId) } })
}

export async function undoMessage(messageId: string | undefined, context: ChangeContext) {
  return apply(context, { undo: { messageId: parse(z.uuid().toLowerCase().optional(), messageId) } })
}

export async function saveChart(input: unknown, context: ChangeContext) {
  return apply(context, { chart: parse(saveChartSchema, input) })
}

export async function removeChart(input: unknown, context: ChangeContext) {
  return apply(context, { chart: parse(removeChartSchema, input) })
}

export async function changeRule(input: unknown, context: ChangeContext) {
  return apply(context, { rule: parse(ruleSchema, input) })
}

export async function changeNote(input: unknown, context: ChangeContext & { editId?: string, append?: boolean }) {
  const note = parse(noteWriteSchema, input)
  const editId = parse(z.uuid().toLowerCase().optional(), context.editId)
  if (editId && (context.scope || context.messageId || 'remove' in note)) {
    throw new EngineError('VALIDATION', 'Сессия редактирования доступна для ручного создания и обновления записи в памяти.')
  }
  const result = await apply(context, { note, editId, append: context.append })
  return { groupId: result.groupId, id: result.note!.id, version: result.note!.version }
}

export async function acceptRuleSuggestion(messageId: string, context: ChangeContext) {
  if (!context.scope || !context.messageId) scopeViolation()
  return apply(context, { ruleSuggestionId: parse(z.uuid().toLowerCase(), messageId) })
}
