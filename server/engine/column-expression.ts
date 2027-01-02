import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ComputedField, RollupField } from '../../shared/commands'
import type { FormulaInput, FormulaNode, FormulaTree } from '../../shared/formula'
import { formulaFields } from '../../shared/formula'
import { renderFormulaTree } from '../../shared/formula-text/tree'
import type { ColumnExpression } from '../../shared/formula-text/types'
import type { Field } from '../db/schema'
import { dependency } from './catalog'
import type { CommandContext } from './commands'
import { EngineError } from './errors'
import { validateComputedField } from './query'
import { resolveComputed } from './resolve-computed'

type Leaf = Extract<FormulaInput, { op: 'field' | 'previous' }>
type Reference = Extract<FormulaNode, { op: 'field' }>
type SourceContext = Pick<CommandContext, 'tx' | 'resolve' | 'access'>
type HiddenField = Pick<Field, 'id' | 'collectionId' | 'name' | 'type' | 'unit' | 'computed' | 'aggregates'>

// Один обход в обе стороны. В запросе и просмотре — местные имена,
// в сохранённой формуле — только настоящие ID.
function mapTree<T extends Leaf, R extends Leaf>(tree: FormulaTree<T>, leaf: (ref: T) => R) {
  return renderFormulaTree<T, FormulaTree<R>>(tree, {
    leaf, value: v => v, round: (value, scale) => ({ op: 'round', value, scale }),
    firstOf: items => ({ op: 'firstOf', items }),
    arithmetic: (op, left, right) => ({ op, left, right }), parentheses: value => value,
  })
}

export function savedColumn(field: Field, siblings: Map<string, Field>): ColumnExpression {
  const definition = field.computed
  if (!definition || 'technicalFor' in definition && definition.technicalFor) {
    throw new EngineError('VALIDATION', 'Выберите столбец с расчётом.')
  }
  if ('aggregate' in definition) {
    if (definition.baseline) return { formula: { op: 'previous' } }
    return { formula: { op: 'field', fieldId: '$rollup1' }, rollups: { rollup1: definition } }
  }
  const rollups: Record<string, RollupField> = {}
  const keys = new Map<string, string>()
  const formula = mapTree<Reference, Leaf>(definition, ref => {
    const source = !ref.via && siblings.get(ref.fieldId)?.computed
    if (!source || !('aggregate' in source) || source.technicalFor !== field.id) return ref
    if (!source.technicalRole) return { op: 'previous' }
    let key = keys.get(ref.fieldId)
    if (!key) {
      key = 'rollup' + (keys.size + 1)
      keys.set(ref.fieldId, key)
      const input = { ...source }
      delete input.technicalFor
      delete input.technicalRole
      rollups[key] = input
    }
    return { op: 'field', fieldId: '$' + key }
  })
  return { formula, ...(keys.size && { rollups }) }
}

export function checkColumnType(original: Field | undefined, type: Field['type'], unit: Field['unit']) {
  if (original && (original.unit !== unit || !['decimal', 'money', 'integer'].includes(original.type)
    || (type === 'money') !== (original.type === 'money'))) {
    throw new EngineError('VALIDATION', 'Формула должна сохранить тип и единицу исходного столбца.', {},
      'commands[].formula, изменились тип или единица')
  }
}

export async function columnCalculation(
  context: SourceContext, collectionId: string, expression: ColumnExpression, name: string, siblings: Field[], original?: Field,
) {
  const { tx, access, resolve } = context
  const ownerId = original?.id ?? randomUUID()
  const extra: HiddenField[] = []
  const taken = new Set([name, ...siblings.map(f => f.name)].map(value => value.toLowerCase()))
  function add(definition: RollupField, measure: Pick<Field, 'type' | 'unit'>, input: boolean) {
    let candidate = ''
    for (let i = 1; !candidate || taken.has(candidate.toLowerCase()); i++) {
      const suffix = (input ? ', вход расчёта' : ', прежний свод') + (i > 1 ? ' ' + i : '')
      candidate = name.slice(0, 200 - suffix.length).trimEnd() + suffix
    }
    taken.add(candidate.toLowerCase())
    const id = randomUUID()
    extra.push({
      id, collectionId, name: candidate, type: measure.type, unit: measure.unit, aggregates: [],
      computed: { ...definition, technicalFor: ownerId, ...(input && { technicalRole: 'input' }) },
    })
    return id
  }
  const former = siblings.filter(f => f.computed && 'technicalFor' in f.computed && f.computed.technicalFor === ownerId)
  const obsolete = new Map<string, Field>()
  let previous: string | undefined
  for (const field of former) {
    if (field.computed && 'technicalRole' in field.computed && field.computed.technicalRole) obsolete.set(field.id, field)
    else previous = field.id
  }
  const old = original?.computed
  if (old && 'aggregate' in old && old.technicalFor) dependency('Служебный свод менять нельзя. Выберите основной столбец.', ownerId)
  const { formula, rollups = {} } = expression
  const names = new Map<string, string>()
  for (const [key, spec] of Object.entries(rollups)) {
    const ref = '$' + key
    // Формула уже содержит выбор направления и времени, в том числе у старых сводов.
    const input = await resolveComputed(context, spec, false)
    const { type, unit } = await validateComputedField(tx, collectionId, input, access)
    // Простой свод сам служит видимым столбцом. У замены расчёта сохраняем
    // прежнее дерево и его историю на общих основаниях.
    if (!original && formula.op === 'field' && !formula.via && formula.fieldId === ref && Object.keys(rollups).length === 1) {
      return { ownerId, extra, obsolete, computed: input as ComputedField }
    }
    // Как в jsonb, пропускаем отсутствующие необязательные поля.
    const stored: RollupField = JSON.parse(JSON.stringify({ ...input, technicalFor: ownerId, technicalRole: 'input' }))
    const existing = [...obsolete.values()].find(f => isDeepStrictEqual(f.computed, stored))
    names.set(ref, existing?.id ?? add(input, { type, unit: unit ?? null }, true))
    if (existing) obsolete.delete(existing.id)
  }
  if (original && old && 'aggregate' in old) previous = add(old, original, false)
  const used = new Set<string>()
  const computed = mapTree<Leaf, Reference>(formula, ref => {
    if (ref.op === 'previous') {
      if (!previous) throw new EngineError('VALIDATION', 'У этого столбца нет прежнего свода. Укажите другой вариант для firstOf.', {},
        'commands[].formula, нет прежнего свода')
      return { op: 'field', fieldId: previous }
    }
    const local = !ref.via && names.get(ref.fieldId)
    if (local) used.add(ref.fieldId)
    const fieldId = local || resolve(ref.fieldId)
    obsolete.delete(fieldId)
    return { op: 'field', fieldId, ...(ref.via && { via: resolve(ref.via) }) }
  })
  if (used.size !== names.size) throw new EngineError('VALIDATION', 'Уберите своды, которых нет в формуле.')
  if (new Set(formulaFields(computed).map(f => (f.via ?? '') + '/' + f.fieldId)).size > 16) {
    throw new EngineError('VALIDATION', 'В формуле допустимо до 16 источников.')
  }
  return { ownerId, computed, extra, obsolete }
}
