import { isDeepStrictEqual } from 'node:util'
import { and, eq, sql } from 'drizzle-orm'
import type { Command, Plan, RollupField } from '../../shared/commands'
import type { FormulaInput, FormulaNode } from '../../shared/formula'
import { formulaFields } from '../../shared/formula'
import type { CellValue } from '../../shared/model'
import { querySchema } from '../../shared/query'
import type { Tx } from '../db'
import { fields, type Change, type Field, type FormulaChange } from '../db/schema'
import { checkVersion, dependency, getCollection, getField, listFields } from './catalog'
import type { CommandContext } from './commands'
import { checkIntegerResult, seedMarkers, setCalculation } from './convert-to-computed'
import { EngineError } from './errors'
import { checkEventField } from './event-config'
import { executeQuery, validateComputedField } from './query'
import { checkQueryDependencies } from './query-dependencies'
import { queryCalendar } from './query/filters'

type SetFormula = Extract<Command, { op: 'setFormula' }>

function resolveTree(node: FormulaInput, resolve: CommandContext['resolve'], previous?: string): FormulaNode {
  switch (node.op) {
    case 'previous':
      if (!previous) {
        throw new EngineError('VALIDATION', 'У этого столбца нет прежнего свода. Укажите другой вариант для firstOf.', {},
          'commands[].formula, нет прежнего свода')
      }
      return { op: 'field', fieldId: previous }
    case 'field': return { op: 'field', fieldId: resolve(node.fieldId), ...(node.via && { via: resolve(node.via) }) }
    case 'value': return node
    case 'round': return { ...node, value: resolveTree(node.value, resolve, previous) }
    case 'firstOf': return { op: 'firstOf', items: node.items.map(item => resolveTree(item, resolve, previous)) }
    default: return { op: node.op, left: resolveTree(node.left, resolve, previous), right: resolveTree(node.right, resolve, previous) }
  }
}

async function preserveRollup(tx: Tx, original: Field, definition: RollupField, siblings: Field[]) {
  const taken = new Set(siblings.map(f => f.name.toLowerCase()))
  let name: string
  let i = 1
  do {
    const suffix = i === 1 ? ', прежний свод' : ', прежний свод ' + i
    name = original.name.slice(0, 200 - suffix.length).trimEnd() + suffix
    i++
  } while (taken.has(name.toLowerCase()))
  // Только метаданные. Ссылки на существующие поля отметки и её момента не меняются.
  const [field] = await tx.insert(fields).values({
    collectionId: original.collectionId, name, type: original.type, unit: original.unit,
    aggregates: [], computed: { ...definition, technicalFor: original.id },
  }).returning()
  return field!
}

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

export async function setFormula(ctx: CommandContext, cmd: SetFormula): Promise<Change[]> {
  const { tx, access, now, timeZone, resolve } = ctx
  const original = cmd.fieldId ? await getField(tx, resolve(cmd.fieldId)) : undefined
  if (original) checkVersion(original, cmd.expectedVersion)
  const collection = await getCollection(tx, original?.collectionId ?? resolve(cmd.collectionId!))
  const local = access?.publishedIn(collection.sectionId)
  const changes: Change[] = []
  let previous: string | undefined
  if (original?.computed) {
    const siblings = await listFields(tx, original.collectionId)
    if ('aggregate' in original.computed) {
      if (original.computed.technicalFor) dependency('Служебный свод менять нельзя. Выберите основной столбец.', original.id)
      const field = await preserveRollup(tx, original, original.computed, siblings)
      previous = field.id
      changes.push({ kind: 'field', before: null, parentId: null, after: Object.assign(field, { setupStep: true }) })
    }
    else {
      previous = siblings.find(f => f.computed && 'technicalFor' in f.computed && f.computed.technicalFor === original.id)?.id
    }
  }
  const formula = resolveTree(cmd.formula, id => {
    if (cmd.ref && id === '$' + cmd.ref) {
      throw new EngineError('VALIDATION', 'Циклическая зависимость. Столбец ссылается на себя.', {},
        'commands[].formula, ссылка на себя')
    }
    return resolve(id)
  }, previous)
  const { type, unit } = await validateComputedField(tx, collection.id, formula, local, original?.id)
  const rows: FormulaChange['rows'] = []
  let field: Field
  if (original) {
    if (original.unit !== unit || !['decimal', 'money', 'integer'].includes(original.type)
      || (type === 'money') !== (original.type === 'money')) {
      throw new EngineError('VALIDATION', 'Формула должна сохранить тип и единицу исходного столбца.', {},
        'commands[].formula, изменились тип или единица')
    }
    if (!original.computed && !cmd.seedMarkers) {
      if (collection.titleFieldId === original.id) dependency('Сначала выберите другой столбец для названия записи.', original.id)
      await checkEventField(tx, original.id, true)
      await checkQueryDependencies(tx, 'conversion', original.id, undefined, local)
    }
    if (cmd.seedMarkers) {
      const seeded = await seedMarkers(tx, original.id, formula, timeZone, access, now)
      field = seeded.field
      changes.push(...seeded.changes)
    }
    else field = (await setCalculation(tx, original, formula, [])).after as Field
    await checkDependents(tx, field.id)
  }
  else {
    const [created] = await tx.insert(fields).values({
      collectionId: collection.id, name: cmd.name!, computed: formula, type, unit, aggregates: [],
    }).returning()
    field = created!
  }
  if (cmd.ref) ctx.bind(cmd.ref, field.id)
  const formulaChange = { fieldId: field.id, name: field.name, created: !original, rows, ...(cmd.seedMarkers && { seedMarkers: true as const }) }
  changes.push({ kind: 'field', parentId: null, before: original ?? null, after: { ...field, formulaChange } })
  return changes
}
