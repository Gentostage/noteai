import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { ChatScope } from '../../shared/chat'
import { removeChartSchema, saveChartSchema, type ChartWrite } from '../../shared/charts'
import { messageSchema, planSchema } from '../../shared/commands'
import type { Message, Plan } from '../../shared/commands'
import { noteWriteSchema } from '../../shared/notes'
import { entryCommandsSchema, type EntryCommand, type EntryResult } from '../../shared/planner'
import { ruleSchema } from '../../shared/rules'
import { widgetPlanSchema, type WidgetPlan } from '../../shared/widgets'
import { withTransaction } from '../db'
import type { Tx } from '../db'
import { catalogState, changeGroups, fields, journal, messageFiles } from '../db/schema'
import type { Change } from '../db/schema'
import { execute, type CommandContext } from './commands'
import { finishEvents } from './event-data'
import { planGoalFeedback } from './goal-query'
import { setupNewEvents } from './new-events'
import { finishRequiredFields } from './required-fields'
import { finishFormulas, formulaInputs } from './set-formula'
import { databaseError, EngineError, parse } from './errors'
import { authorizeUndoTarget, reverseGroups, type UndoTarget } from './undo'
import { writeChart } from './charts'
import { writeAcceptedRule, writeNote, writeRule } from './rules'
import { saveEdit, type NoteWrite } from './note-edits'
import type { DataChange } from '../../shared/live'
import { describeChange } from './live'
import { writeEntries } from './entry-write'
import { chatAccess, scopeViolation, setupRuleOwners, type ChatAccess } from './scope'
import { setupOverview, writeWidgets } from './widgets'

export { listNotes, listRules, readNote } from './rules'
export { findEntries, readEntry, readNotebookTree } from './entry-read'
export { findEntryLinks, savedEntryLinks } from './entry-links'
export { clearExpiredEntries } from './entry-life'
export { plannerCalendar } from './planner-calendar'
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
export { listWidgets, listWidgetTemplates, readOverview } from './widget-views'

export type ChangeContext = Message & {
  pool: Pool, messageId?: string, timeZone?: string, now?: Date, scope?: ChatScope, retryGroupIds?: string[],
  onCommit?: (change: DataChange) => void,
}

export async function runCommands(tx: Tx, commands: Plan, timeZone: string, now: Date, access?: ChatAccess) {
  const refs = new Map<string, string>()
  const changes: Change[] = []
  function resolve(id: string) {
    if (!id.startsWith('$')) return id.toLowerCase()
    const value = refs.get(id.slice(1))
    if (!value) throw new EngineError('NOT_FOUND', `Локальная ссылка ${id} ещё не объявлена.`, { ref: id })
    return value
  }
  function bind(ref: string, id: string) {
    if (refs.has(ref)) throw new EngineError('VALIDATION', `Локальная ссылка $${ref} уже занята.`)
    refs.set(ref, id)
  }
  const mayBind = commands.some(c => (access && c.op === 'createCollection') || (c.op === 'setEvent' && c.event?.obligation?.objectFieldId))
  const planStartedAt = mayBind
    ? (await tx.execute<{ at: string }>(sql`SELECT to_json(clock_timestamp()) AS at`)).rows[0]!.at
    : undefined
  const context: CommandContext = {
    tx, resolve, bind, access, timeZone, now, planStartedAt,
    async run(command) {
      const result = await execute(context, command)
      if (Array.isArray(result)) throw new EngineError('DATABASE', 'Ожидался один шаг изменения.')
      return result
    },
  }
  const createdSectionRefs = new Map<string, number>()
  const planContext = { ...context, autoEventRoles: true, createdSectionRefs }
  const inputs = await formulaInputs(context, commands)
  for (const [index, command] of commands.entries()) {
    try {
      const ref = 'ref' in command ? command.ref : undefined
      if (ref && refs.has(ref)) throw new EngineError('VALIDATION', `Локальная ссылка $${ref} уже занята.`)
      const change = await execute(planContext, command).catch(databaseError)
      if (Array.isArray(change)) changes.push(...change)
      else {
        if (ref) {
          bind(ref, change.after.id)
          if (command.op === 'createSection') createdSectionRefs.set('$' + ref, 0)
        }
        changes.push(change)
      }
    }
    catch (error) {
      if (error instanceof EngineError) {
        if (error.code === 'SECTION_REQUIRED') throw error
        if (error.code === 'SCOPE_VIOLATION') {
          Object.assign(error.details, { commandIndex: index + 1, command: command.op })
          throw error
        }
        throw new EngineError(error.code, `Команда ${index + 1} (${command.op}). ${error.message}`, {
          ...error.details, index, op: command.op,
        })
      }
      throw error
    }
  }
  if (access && mayBind) {
    const disabled = new Set(commands.flatMap(c => c.op === 'setEvent' && !c.event ? [resolve(c.collectionId)] : []))
    await setupNewEvents(context, changes, disabled)
  }
  await finishEvents(tx, [changes], timeZone, now, access)
  await finishFormulas(context, changes, inputs)
  await access?.checkSetup(changes)
  await finishRequiredFields(tx, changes)
  return { changes, refs: Object.fromEntries(refs) }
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

type VerifyPlan = (tx: Tx, phase: 'before' | 'after', changes: Change[]) => Promise<void>
type Operation = { commands: Plan, buildOverview?: boolean, verify?: VerifyPlan } | { chart: ChartWrite } | { widgets: WidgetPlan }
  | { undo: UndoTarget } | { rule: z.infer<typeof ruleSchema> } | { ruleSuggestionId: string } | { note: NoteWrite, editId?: string }
  | { entries: EntryCommand[], editId?: string, windowId?: string, photoNames?: string[] }

// Итог возвращается также при повторе clientId, даже если позже записи изменились.
function operationResult(changes: Pick<Change, 'kind' | 'after'>[], operation: Operation) {
  if ('entries' in operation && changes.some(c => c.kind !== 'entry')) {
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
    ...('entries' in operation ? { entries: changes.flatMap(({ after }) =>
      'setupStep' in after ? [] : [{ id: after.id, version: after.version }]) } : {}),
  }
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
    if (messageId) await access?.message(messageId)
    if (access && messageId && ('undo' in operation || ('commands' in operation && !operation.verify))) {
      const [photo] = await tx.select({ id: messageFiles.fileId }).from(messageFiles)
        .where(eq(messageFiles.messageId, messageId)).limit(1)
      if (photo) throw new EngineError('VALIDATION', 'Изменения по фото нужно подтвердить на карточке.')
    }
    const edit = { requestId, source, schemaVersion: currentVersion, expectedSchemaVersion }
    if ('note' in operation && operation.editId) {
      return saveEdit(tx, 'rule', 'id' in operation.note ? operation.note : {}, operation.editId, edit, async () => {
        const change = await writeNote(tx, operation.note)
        notice = describeChange([change])
        return change
      })
    }
    if ('entries' in operation && operation.editId) {
      const first = operation.entries[0]!
      const saved = await saveEdit(tx, 'entry', 'id' in first ? first : {}, operation.editId, { ...edit, windowId: operation.windowId }, async () => {
        const { changes } = await writeEntries(tx, operation.entries, { timeZone, now })
        notice = describeChange(changes)
        return changes
      })
      return { ...saved, entries: [saved.note] }
    }
    if (access && 'undo' in operation) await authorizeUndoTarget(tx, operation.undo, access)
    const scopedId = access && !messageId ? `scope:${access.chatId}:${requestId}` : requestId
    const clientId = 'ruleSuggestionId' in operation ? `rule-suggestion:${operation.ruleSuggestionId}:${requestId}`
      : 'note' in operation ? `notes:${scopedId}` : 'entries' in operation ? `entries:${scopedId}` : scopedId
    const [previous] = await tx.select().from(changeGroups).where(eq(changeGroups.clientId, clientId))
    if (previous) {
      if (access && previous.messageId !== (messageId ?? null)) scopeViolation()
      if (previous.source !== source || previous.messageId !== (messageId ?? null)
        || Boolean(previous.undoOf) !== ('undo' in operation)
        || ('undo' in operation && 'groupId' in operation.undo && operation.undo.groupId !== previous.undoOf)) {
        throw new EngineError('CONFLICT', 'Этот clientId уже использован для другого сообщения.', { clientId })
      }
      const entries = await tx.select().from(journal).where(eq(journal.groupId, previous.id)).orderBy(journal.position)
      if (access) {
        const refs = new Set(Object.values(previous.refs))
        let setupRules: ReadonlyMap<string, string> | undefined
        if (access.sectionId === null) {
          if ('commands' in operation) setupRules = setupRuleOwners(entries)
          else if ('undo' in operation && previous.undoOf) {
            const original = await tx.select().from(journal).where(eq(journal.groupId, previous.undoOf)).orderBy(journal.position)
            setupRules = setupRuleOwners(original)
          }
        }
        for (const entry of entries) {
          if (entry.kind === 'entry' || entry.kind === 'goal') await access.changeOwner(entry)
          else if (entry.kind === 'rule') {
            if (!('ruleSuggestionId' in operation)) await access.changeOwner(entry, setupRules)
          }
          else if (access.sectionId && (refs.has(entry.after.id) || 'allocation' in entry.after || entry.after.goalResults
            || 'inferredRoles' in entry.after || 'formulaChange' in entry.after
            || ('event' in entry.after && entry.after.event?.obligation?.objectFieldId))) {
            await access.changeOwner(entry)
          }
        }
      }
      return { groupId: previous.id, schemaVersion: previous.schemaVersion, refs: previous.refs, ...operationResult(entries, operation) }
    }
    if (expectedSchemaVersion !== undefined && expectedSchemaVersion !== currentVersion) {
      throw new EngineError('CONFLICT', 'Схема изменилась. Перечитайте каталог перед применением плана.', {
        expected: expectedSchemaVersion, actual: currentVersion,
      })
    }
    let refs: Record<string, string> = {}
    let batches: { changes: Change[], undoOf?: string }[]
    if ('undo' in operation) {
      batches = await reverseGroups(tx, operation.undo, timeZone, access, now)
      await finishEvents(tx, batches.map(b => b.changes), timeZone, now, access)
      await finishRequiredFields(tx, batches.flatMap(b => b.changes))
    }
    else if ('rule' in operation || 'ruleSuggestionId' in operation) {
      if ('ruleSuggestionId' in operation && (!messageId || !access)) scopeViolation()
      const change = 'rule' in operation ? await writeRule(tx, operation.rule, access)
        : await writeAcceptedRule(tx, operation.ruleSuggestionId, messageId!, access!)
      refs = { rule: change.after.id }
      batches = [{ changes: [change] }]
    }
    else if ('note' in operation) {
      const change = await writeNote(tx, operation.note, access)
      refs = { rule: change.after.id }
      batches = [{ changes: [change] }]
    }
    else if ('entries' in operation) {
      const plan = await writeEntries(tx, operation.entries, { timeZone, now, photoNames: operation.photoNames }, access)
      refs = plan.refs
      batches = [plan]
    }
    else if ('chart' in operation) {
      const change = await writeChart(tx, operation.chart, timeZone, access)
      refs = { chart: change.after.id }
      batches = [{ changes: [change] }]
    }
    else if ('widgets' in operation) {
      const plan = await writeWidgets(tx, operation.widgets, timeZone, access)
      refs = plan.refs
      batches = [plan]
    }
    else {
      await operation.verify?.(tx, 'before', [])
      const feedback = await planGoalFeedback(tx, operation.commands, timeZone, now, scope)
      const plan = await runCommands(tx, operation.commands, timeZone, now, access)
      await operation.verify?.(tx, 'after', plan.changes)
      if (context.retryGroupIds?.length) await preventDuplicateRows(tx, plan.changes, context.retryGroupIds)
      await setupOverview(tx, plan.changes, timeZone, !!operation.buildOverview, access)
      await feedback?.(plan.changes)
      refs = plan.refs
      batches = [plan]
    }
    const affectsSchema = batches.some(b => b.changes.some(c => !['record', 'edge', 'chart', 'rule', 'widget', 'template', 'entry', 'goal'].includes(c.kind)))
    const schemaVersion = affectsSchema ? currentVersion + 1 : currentVersion
    if (affectsSchema) await tx.update(catalogState).set({ version: schemaVersion }).where(eq(catalogState.id, 1))
    let groupId = ''
    for (const batch of batches) {
      if (!batch.changes.length) continue
      const [group] = await tx.insert(changeGroups).values({
        clientId: groupId ? `undo:${groupId}:${batch.undoOf}` : clientId,
        source, messageId, schemaVersion, refs, undoOf: batch.undoOf,
      }).returning()
      groupId ||= group!.id
      for (let start = 0; start < batch.changes.length; start += 1000) {
        await tx.insert(journal).values(batch.changes.slice(start, start + 1000)
          .map((change, i) => ({ ...change, groupId: group!.id, position: start + i })))
      }
    }
    const changes = batches.flatMap(b => b.changes)
    if (changes.length) notice = describeChange(changes, {
      affectsChat: 'undo' in operation && 'messageId' in operation.undo, byMessage: !!messageId,
    })
    return { groupId, schemaVersion, refs, ...operationResult(changes, operation) }
  })
  // Только после COMMIT. При повторе запроса квитанция не порождает новое событие.
  if (notice) context.onCommit?.(notice)
  return result
}

export async function applyPlan(commands: unknown, context: ChangeContext & { buildOverview?: boolean }, verify?: VerifyPlan) {
  return apply(context, { commands: parse(planSchema, commands), buildOverview: context.buildOverview, verify })
}

export async function changeWidgets(commands: unknown, context: ChangeContext) {
  return apply(context, { widgets: parse(widgetPlanSchema, commands) })
}

export async function changeEntries(input: unknown, context: ChangeContext & { editId?: string, windowId?: string, photoNames?: string[] }): Promise<EntryResult> {
  const entries = parse(entryCommandsSchema, input)
  const editId = parse(z.uuid().toLowerCase().optional(), context.editId)
  const first = entries[0]!
  if (editId && (context.scope || context.messageId || entries.length !== 1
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

export async function changeNote(input: unknown, context: ChangeContext & { editId?: string }) {
  const note = parse(noteWriteSchema, input)
  const editId = parse(z.uuid().toLowerCase().optional(), context.editId)
  if (editId && (context.scope || context.messageId || 'remove' in note)) {
    throw new EngineError('VALIDATION', 'Сессия редактирования доступна для ручного создания и обновления записи в памяти.')
  }
  const result = await apply(context, { note, editId })
  return { groupId: result.groupId, id: result.note!.id, version: result.note!.version }
}

export async function acceptRuleSuggestion(messageId: string, context: ChangeContext) {
  if (!context.scope || !context.messageId) scopeViolation()
  return apply(context, { ruleSuggestionId: parse(z.uuid().toLowerCase(), messageId) })
}
