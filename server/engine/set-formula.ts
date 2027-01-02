import { isDeepStrictEqual } from 'node:util'
import { and, eq, sql } from 'drizzle-orm'
import type { Command, Plan } from '../../shared/commands'
import { formulaFields } from '../../shared/formula'
import type { CellValue } from '../../shared/model'
import { querySchema } from '../../shared/query'
import type { Tx } from '../db'
import { fields, type Change, type Field, type FormulaChange } from '../db/schema'
import { archiveField, changeCatalog, checkVersion, dependency, getCollection, getField, listFields } from './catalog'
import { checkColumnType, columnCalculation } from './column-expression'
import type { CommandContext } from './commands'
import { checkIntegerResult, seedMarkers, setCalculation } from './convert-to-computed'
import { EngineError } from './errors'
import { checkEventField } from './event-dependencies'
import { executeQuery, validateComputedField } from './query'
import { checkQueryDependencies } from './query-dependencies'
import { queryCalendar } from './query/filters'
import { ChatAccess } from './scope'

type SetFormula = Extract<Command, { op: 'setFormula' }>

async function values(tx: Tx, field: Field, calendar: ReturnType<typeof queryCalendar>) {
  const collection = await getCollection(tx, field.collectionId)
  const titleFieldId = collection.titleFieldId ?? (await listFields(tx, field.collectionId)).find(f => f.type === 'text')?.id
  const query = querySchema.parse({
    collectionId: field.collectionId, timeline: 'all', limit: 1000,
    select: [{ key: 'value', field: { fieldId: field.id } },
      ...(titleFieldId ? [{ key: 'label', field: { fieldId: titleFieldId } }] : [])],
  })
  const result = new Map<string, { value: CellValue, label?: string }>()
  for (let offset = 0; ; offset += query.limit) {
    const { rows } = await executeQuery(tx, { ...query, offset }, calendar)
    for (const { id, label, value } of rows) {
      const title = typeof label === 'string' ? label : label && typeof label === 'object' && 'label' in label ? label.label : undefined
      result.set(String(id), { value: value ?? null, ...(title?.trim() && { label: title.trim().replaceAll(/\s+/g, ' ').slice(0, 160) }) })
    }
    if (rows.length < query.limit) break
  }
  return result
}

// Прежняя формула может зависеть от другого столбца, меняемого этим же
// планом. Снимаем значения по доступным ID до первой команды.
export async function formulaInputs(ctx: CommandContext, commands: Plan) {
  const inputs = new Map<string, Awaited<ReturnType<typeof values>>>()
  for (const [index, command] of commands.entries()) {
    if (command.op !== 'setFormula' || !command.fieldId || command.fieldId.startsWith('$')) continue
    const id = ctx.resolve(command.fieldId)
    if (inputs.has(id)) continue
    try {
      await ctx.access?.field(id)
      const field = await getField(ctx.tx, id)
      inputs.set(id, await values(ctx.tx, field, queryCalendar(ctx.timeZone, ctx.now)))
    }
    catch (error) {
      if (error instanceof EngineError) Object.assign(error.details, { commandIndex: index + 1, command: command.op })
      throw error
    }
  }
  return inputs
}

// Числа могут приходить с разным масштабом, в том числе из сохранённого ввода.
function comparable(value: CellValue): unknown {
  if (Array.isArray(value)) return value.map(comparable)
  if (value && typeof value === 'object' && 'amount' in value) return [value.currency, comparable(value.amount)]
  if (typeof value !== 'string' && typeof value !== 'number') return value
  const text = String(value).replace(/^(-?)0+(?=\d)/, '$1')
  const simple = text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text
  return simple === '-0' ? '0' : simple
}

export async function finishFormulas(ctx: CommandContext, changes: Change[], inputs: Awaited<ReturnType<typeof formulaInputs>>) {
  const calendar = queryCalendar(ctx.timeZone, ctx.now)
  for (const { after } of changes) {
    if (!('formulaChange' in after) || !after.formulaChange) continue
    const report = after.formulaChange
    const current = await values(ctx.tx, after, calendar)
    const previous = inputs.get(after.id)
    report.rows = Array.from(current, ([id, { label, value }]) => {
      if (after.type === 'integer') checkIntegerResult(value)
      const before = previous?.get(id)?.value ?? null
      return { id, ...(label && { label }), before, after: value, changed: !isDeepStrictEqual(comparable(before), comparable(value)) }
    })
  }
}

// Замена count обычным числом может нарушить допустимое раньше сочетание
// счётчика с целым количеством. Проверяем зависимые формулы до фиксации плана.
async function checkDependents(tx: Tx, id: string) {
  const formulas = await tx.select().from(fields).where(and(eq(fields.archived, false), sql`${fields.computed} ? 'op'`))
  for (const field of formulas) {
    const tree = field.computed
    if (!tree || !('op' in tree) || !formulaFields(tree).some(ref => ref.fieldId === id)) continue
    await validateComputedField(tx, field.collectionId, tree, undefined, field.id)
  }
}

// При отмене прежние входы должны вернуться раньше их владельца.
async function archiveFormulaInput(tx: Tx, input: Field, access?: ChatAccess) {
  const change = await changeCatalog(tx, 'field', input.id, { archived: true }, { expectedVersion: input.version }, access)
  Object.assign(change.after, { setupStep: true })
  return change
}

export async function archiveColumn({ tx, resolve, access }: CommandContext, cmd: Extract<Command, { op: 'archiveField' }>) {
  const field = await getField(tx, resolve(cmd.fieldId))
  const changes = await archiveField(tx, field, cmd.expectedVersion, access)
  if (field.computed && 'op' in field.computed) {
    for (const input of await listFields(tx, field.collectionId)) {
      const source = input.computed
      if (source && 'technicalRole' in source && source.technicalRole === 'input' && source.technicalFor === field.id) {
        changes.push(await archiveFormulaInput(tx, input, access))
      }
    }
  }
  return changes
}

export async function setFormula(ctx: CommandContext, cmd: SetFormula): Promise<Change[]> {
  const { tx, access, now, timeZone, resolve } = ctx
  const original = cmd.fieldId ? await getField(tx, resolve(cmd.fieldId)) : undefined
  if (original) checkVersion(original, cmd.expectedVersion)
  const collection = await getCollection(tx, original?.collectionId ?? resolve(cmd.collectionId!))
  // Сохранённые межраздельные своды доступны ручной правке. Новый вход
  // из строки формулы всегда проверяем в границах раздела, как при просмотре.
  const local = access?.publishedIn(collection.sectionId)
    ?? (cmd.rollups ? new ChatAccess(tx, '', collection.sectionId) : undefined)
  const changes: Change[] = []
  const siblings = original?.computed || cmd.rollups ? await listFields(tx, collection.id) : []
  const sources = { tx, access: local, resolve(id: string) {
    if (cmd.ref && id === '$' + cmd.ref) {
      throw new EngineError('VALIDATION', 'Циклическая зависимость. Столбец ссылается на себя.', {},
        'commands[].formula, ссылка на себя')
    }
    return resolve(id)
  } }
  const { ownerId, computed: formula, extra, obsolete } = await columnCalculation(
    sources, collection.id, cmd, original?.name ?? cmd.name!, siblings, original,
  )
  if (extra.length) {
    const created = await tx.insert(fields).values(extra).returning()
    for (const field of created) changes.push({ kind: 'field', before: null, parentId: null, after: Object.assign(field, { setupStep: true }) })
  }
  const { type, unit } = await validateComputedField(tx, collection.id, formula, local, ownerId)
  checkColumnType(original, type, unit ?? null)
  const rows: FormulaChange['rows'] = []
  let field: Field
  if (original) {
    if (!original.computed && !cmd.seedMarkers) {
      if (collection.titleFieldId === original.id) dependency('Сначала выберите другой столбец для названия записи.', original.id)
      await checkEventField(tx, original.id, true)
      await checkQueryDependencies(tx, 'conversion', original.id, undefined, local)
    }
    if (cmd.seedMarkers && 'op' in formula) {
      const seeded = await seedMarkers(tx, original.id, formula, timeZone, access, now)
      field = seeded.field
      changes.push(...seeded.changes)
    }
    else field = (await setCalculation(tx, original, formula, [])).after as Field
    await checkDependents(tx, field.id)
  }
  else {
    const [created] = await tx.insert(fields).values({
      id: ownerId, collectionId: collection.id, name: cmd.name!, computed: formula, type, unit, aggregates: [],
    }).returning()
    field = created!
  }
  if (cmd.ref) ctx.bind(cmd.ref, field.id)
  const formulaChange = { fieldId: field.id, name: field.name, created: !original, rows, ...(cmd.seedMarkers && { seedMarkers: true as const }) }
  changes.push({ kind: 'field', parentId: null, before: original ?? null, after: { ...field, formulaChange } })
  for (const input of obsolete.values()) changes.push(await archiveFormulaInput(tx, input, local))
  return changes
}
