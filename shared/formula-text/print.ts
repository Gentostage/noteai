import type { NamedInput } from '../formula'
import type { WidgetFormulaBinding, WidgetInput } from '../widgets'
import { requiresSourceRef, sourceCollection, sourceDisplay, sourceMetric, sourceSettings, sourceSignature } from './input-shape'
import { availableNames, entityHint, quoteName, type AvailableNames } from './names'
import { join, printAggregate, printTree, reference, selected } from './print-document'
import { functionLabels } from './syntax'
import type { FormulaDocument, FormulaScope } from './types'

export { printColumnFormula } from './column-print'

function printSource(source: NonNullable<ReturnType<typeof sourceDisplay>>, names: AvailableNames, anchor?: string) {
  const { field, collection } = source
  const table = selected(entityHint('collection', collection, names.collections))
  const column = field && selected(entityHint('field', field, names.fields(collection)))
  if (source.kind === 'record') {
    return join([table, selected(entityHint('record', source.record, names.records(collection))), column!], '.')
  }
  const target = column ? join([table, column], '.') : table
  return printAggregate(source.metric.op, target, source.filters, collection, names, anchor)
}

function opaque(input: WidgetInput, name: string, names: AvailableNames) {
  const collection = sourceCollection(input, names)
  let label = name
  if (collection && input.kind === 'query') {
    const { query } = input
    const metric = sourceMetric(input)
    const field = metric && 'field' in metric && names.fields(collection, true).find(item => item.id === metric.field.fieldId)
    if (metric && metric.op !== 'relatedCount') {
      label = `${functionLabels[metric.op]}(${[collection.name, field ? field.name : undefined].filter(Boolean).join('.')})`
    }
    const details = [
      query.timeline === 'current' ? 'по текущий момент' : query.timeline === 'future' ? 'будущие записи' : '',
      query.sinceLast ? 'с последней отметки' : '',
      query.movements ? 'с перемещениями' : '',
      query.excludeMarked || query.excludeMarkers || query.filters.length || query.recordIds ? 'с отбором' : '',
      query.groupBy.length ? 'с группировкой' : '',
    ].filter(Boolean)
    if (details.length) label += ` · ${details.join(', ')}`
  }
  else if (collection && input.kind === 'record') {
    const field = names.fields(collection, true).find(item => item.id === input.fieldId)
    const record = names.records(collection).find(item => item.id === input.recordId)
    label = [collection.name, record?.name, field?.name].filter(Boolean).join(' · ')
  }
  return reference(quoteName(label), { kind: 'block', id: name })
}

export function printFormula(binding: WidgetFormulaBinding, scope: FormulaScope): FormulaDocument {
  const names = availableNames(scope)
  const sourceKeys = new Map<string, number>()
  for (const input of Object.values(binding.inputs)) {
    const key = sourceSignature(input, names)
    if (key !== undefined) sourceKeys.set(key, (sourceKeys.get(key) ?? 0) + 1)
  }
  return printTree<NamedInput>(binding.formula, ({ name }) => {
    const input = Object.hasOwn(binding.inputs, name) ? binding.inputs[name] : undefined
    if (!input) return reference(quoteName(name), { kind: 'block', id: name })
    const key = sourceSignature(input, names)
    const source = sourceDisplay(input, names)
    if (!source) return opaque(input, name, names)
    const needsAnchor = key !== undefined && sourceKeys.get(key)! > 1 || input.kind === 'query' && requiresSourceRef(input)
    const anchor = input.kind === 'query' && needsAnchor
      ? Object.entries(scope.original?.inputs ?? {}).find(([id, saved]) => id === name && saved.kind === 'query'
        && sourceSettings(saved) === sourceSettings(input))?.[0]
        ?? Object.entries(scope.original?.inputs ?? {}).find(([, saved]) => saved.kind === 'query'
          && sourceSettings(saved) === sourceSettings(input))?.[0]
      : undefined
    return !needsAnchor || anchor ? printSource(source, names, anchor) : opaque(input, name, names)
  })
}
