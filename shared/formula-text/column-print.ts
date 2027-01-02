import type { RollupField } from '../commands'
import { describeCalculation } from '../formula-label'
import type { CollectionMeta, FieldMeta } from '../model'
import {
  columnOwner, defaultTimeline, linkedCollection, previousId, rollupSettings, visibleRollup,
} from './column-shape'
import type { ColumnLeaf } from './column-sources'
import { availableNames, entityHint, quoteName, type AvailableNames } from './names'
import { join, printAggregate, printTree, reference, selected } from './print-document'
import type { ColumnExpression, FormulaDocument, FormulaScope } from './types'

function printRollup(
  definition: RollupField, name: string, owner: CollectionMeta, scope: FormulaScope, names: AvailableNames,
) {
  const display = visibleRollup(definition, owner, names)
  const original = scope.originalColumn?.rollups ?? {}
  const settings = rollupSettings(definition)
  const anchor = Object.keys(original).find(key => key === name && rollupSettings(original[key]!) === settings)
    ?? Object.keys(original).find(key => rollupSettings(original[key]!) === settings)
  const needsAnchor = display && (definition.timeline !== defaultTimeline(display.collection) || definition.excludeMarked || definition.technicalFor)
  if (!display || needsAnchor && !anchor) {
    return reference(quoteName(describeCalculation(definition, scope.catalog)), { kind: 'block', id: name })
  }
  const { field, collection, links, link, filters } = display
  const table = entityHint('collection', collection, names.collections)
  const path = links.length === 1
    ? reference(table.insert, { kind: 'link', id: link.id })
    : join([selected(table), selected(entityHint('link', link, links))], ' @ ')
  const column = field && selected(entityHint('field', field, names.fields(collection)))
  return printAggregate(definition.aggregate, column ? join([path, column], '.') : path, filters, collection, names, anchor)
}

function selectedField(id: string, fields: FieldMeta[]) {
  const field = fields.find(item => item.id === id)
  return field ? selected(entityHint('field', field, fields))
    : reference(quoteName('Недоступный столбец'), { kind: 'field', id })
}

export function printColumnFormula(expression: ColumnExpression, scope: FormulaScope): FormulaDocument {
  const names = availableNames(scope)
  const owner = columnOwner(scope, names)
  const fields = owner ? names.fields(owner) : []
  return printTree<ColumnLeaf>(expression.formula, (leaf) => {
    if (leaf.op === 'previous') {
      const field = fields.find(item => item.id === scope.fieldId)
      const label = field ? `Прежний свод · ${field.name}` : 'Прежний свод'
      return reference(quoteName(label), { kind: 'block', id: previousId(scope.fieldId ?? '') })
    }
    const name = leaf.fieldId.slice(1)
    const definition = leaf.fieldId.startsWith('$') ? expression.rollups?.[name] : undefined
    if (definition && owner) return printRollup(definition, name, owner, scope, names)
    if (!leaf.via) return selectedField(leaf.fieldId, fields)
    const via = fields.find(item => item.id === leaf.via)
    const target = via && linkedCollection(via, names)
    return join([selectedField(leaf.via, fields), selectedField(leaf.fieldId, target ? names.fields(target) : [])], '.')
  })
}
