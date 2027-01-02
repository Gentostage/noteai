import type { Aggregate } from '../fields'
import type { FormulaTree } from '../formula'
import type { CollectionMeta } from '../model'
import type { VisibleFilter } from './input-shape'
import { entityHint, quoteName, type AvailableNames } from './names'
import { arithmetic, comparisons, functionLabels, printPeriod, type Comparison } from './syntax'
import { renderFormulaTree, type FormulaLeaf } from './tree'
import type { FormulaDocument, FormulaHint, FormulaRef } from './types'
import { printConstant, printMeasurement } from './values'

type Fragment = FormulaDocument | string

export function join(parts: Fragment[], separator = ''): FormulaDocument {
  let text = ''
  const refs: FormulaRef[] = []
  for (const [index, part] of parts.entries()) {
    if (index) text += separator
    if (typeof part === 'string') text += part
    else {
      const start = text.length
      refs.push(...part.refs.map(ref => ({ ...ref, from: ref.from + start, to: ref.to + start })))
      text += part.text
    }
  }
  return { text, refs }
}

export function reference(text: string, ref: Pick<FormulaRef, 'kind' | 'id'>): FormulaDocument {
  return { text, refs: [{ from: 0, to: text.length, ...ref }] }
}

export function selected(hint: FormulaHint) {
  return reference(hint.insert, hint.ref!)
}

export function printAggregate(
  op: Aggregate, target: FormulaDocument, filters: VisibleFilter[], collection: CollectionMeta, names: AvailableNames, anchor?: string,
) {
  const conditions = filters.map(({ field, filter, option, record }) => {
    if (filter.op === 'inDateRange') return printPeriod(filter.value)
    const column = selected(entityHint('field', field, names.fields(collection)))
    const op = comparisons[filter.op as Comparison['op']]
    const value = (filter as Comparison).value
    let operand: Fragment
    if (option) operand = selected(entityHint('option', option, names.options(field)))
    else if (record) {
      const target = names.collections.find(item => item.id === record.collectionId)!
      operand = selected(entityHint('record', record, names.records(target)))
    }
    else if (typeof value === 'boolean') operand = value ? 'да' : 'нет'
    else if (typeof value === 'object') operand = printMeasurement(value)
    else if (field.type === 'text') operand = quoteName(String(value))
    else if (field.type === 'decimal' || field.type === 'money') operand = String(value).replace('.', ',')
    else operand = String(value)
    return join([column, op, operand], ' ')
  })
  const label = functionLabels[op]
  const method = anchor ? reference(label, { kind: 'input', id: anchor }) : label
  return join([method, '(', join([target, ...conditions], '; '), ')'])
}

export function printTree<T extends FormulaLeaf>(tree: FormulaTree<T>, leaf: (node: T) => FormulaDocument) {
  return renderFormulaTree<T, FormulaDocument>(tree, {
    leaf,
    value: node => join([printConstant(node)]),
    round: (value, scale) => join([functionLabels.round, '(', value, '; ', String(scale), ')']),
    firstOf: items => join([functionLabels.firstOf, '(', join(items, '; '), ')']),
    arithmetic: (op, left, right) => join([left, arithmetic[op], right], ' '),
    parentheses: value => join(['(', value, ')']),
  })
}
