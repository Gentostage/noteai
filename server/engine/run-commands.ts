import { sql } from 'drizzle-orm'
import type { Command, Plan } from '../../shared/commands'
import type { Tx } from '../db'
import type { Change } from '../db/schema'
import { execute, type CommandContext } from './commands'
import { databaseError, EngineError } from './errors'
import { finishEvents } from './event-data'
import { setupNewEvents } from './new-events'
import { finishRequiredFields } from './required-fields'
import type { ChatAccess } from './scope'
import { finishFormulas, formulaInputs } from './set-formula'
import { finishValueMarks } from './value-marks'

function rethrowCommandError(error: unknown, command: Command, index: number): never {
  if (!(error instanceof EngineError) || error.code === 'SECTION_REQUIRED') throw error
  if (error.code === 'SCOPE_VIOLATION') {
    Object.assign(error.details, { commandIndex: index + 1, command: command.op })
    throw error
  }
  throw new EngineError(error.code, `Команда ${index + 1} (${command.op}). ${error.message}`, {
    ...error.details, index, op: command.op,
  }, error.validationReason)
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
    if (refs.has(ref)) throw new EngineError('VALIDATION', `Локальная ссылка $${ref} уже занята.`, {}, 'commands[].ref, имя занято')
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
  const recordSteps = new Map<string, number>()
  const createdSectionRefs = new Map<string, number>()
  const planContext = { ...context, autoEventRoles: true, createdSectionRefs }
  const inputs = await formulaInputs(context, commands)
  for (const [index, command] of commands.entries()) {
    try {
      const ref = 'ref' in command ? command.ref : undefined
      if (ref && refs.has(ref)) throw new EngineError('VALIDATION', `Локальная ссылка $${ref} уже занята.`, {}, 'commands[].ref, имя занято')
      const change = await execute(planContext, command).catch(databaseError)
      if (Array.isArray(change)) {
        changes.push(...change)
        continue
      }
      if (change.kind === 'record' && command.op !== 'deleteRecord') recordSteps.set(change.after.id, index)
      if (ref) bind(ref, change.after.id)
      if (ref && command.op === 'createSection') createdSectionRefs.set('$' + ref, 0)
      changes.push(change)
    }
    catch (error) {
      rethrowCommandError(error, command, index)
    }
  }
  if (access && mayBind) {
    const disabled = new Set(commands.flatMap(c => c.op === 'setEvent' && !c.event ? [resolve(c.collectionId)] : []))
    await setupNewEvents(context, changes, disabled)
  }
  await finishEvents(tx, [changes], timeZone, now, access)
  await finishFormulas(context, changes, inputs)
  await access?.checkSetup(changes)
  await finishRequiredFields(tx, changes, recordSteps)
  await finishValueMarks(context, commands, changes)
  return { changes, refs: Object.fromEntries(refs) }
}
