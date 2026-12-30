import type { ComputedField, RollupField } from './commands'
import { formatCell } from './format'
import type { FormulaNode, FormulaTree, NamedInput } from './formula'
import type { Catalog } from './model'

const operator = { add: '+', subtract: '−', multiply: '×', divide: '÷' }
const aggregate = {
  count: 'Количество заполненных значений', sum: 'Сумма значений', avg: 'Среднее значение',
  min: 'Наименьшее значение', max: 'Наибольшее значение',
}

const quoted = (name: string) => `«${name}»`

export function describeCalculation(calculation: ComputedField, catalog: Pick<Catalog, 'collections' | 'fields'>): string {
  const fields = new Map(catalog.fields.map(field => [field.id, field]))
  const collections = new Map(catalog.collections.map(collection => [collection.id, collection.name]))
  const fieldLabel = (id: string) => {
    const field = fields.get(id)
    return field ? quoted(field.name) : 'значение'
  }
  const source = (collectionId: string | undefined, via: string) => {
    const table = collectionId && collections.get(collectionId)
    const link = fields.get(via)
    return (table ? `из таблицы ${quoted(table)}` : 'из связанной записи') + (link ? ` по связи ${quoted(link.name)}` : '')
  }

  function describeRollup(rollup: RollupField) {
    const { baseline, fieldId, filters, linkFieldId, sourceCollectionId, sinceLast, timeline } = rollup
    const quantity = fieldId ? `${aggregate[rollup.aggregate]} ${fieldLabel(fieldId)}` : 'Количество записей'
    const details = [
      baseline ? 'после отметки' : sinceLast ? 'с последней отметки' : '',
      timeline === 'current' ? 'по текущий момент' : timeline === 'future' ? 'только будущие записи' : '',
      rollup.magnitude ? 'по модулю' : '',
      rollup.movements ? 'с учётом обоих направлений перемещений' : '',
      rollup.excludeMarked ? 'без записей, исключённых из итогов' : '',
      filters.length ? `с фильтрами по полям ${[...new Set(filters.map(filter => fieldLabel(filter.field.fieldId)))].join(', ')}` : '',
    ].filter(Boolean)
    const scope = details.length ? ` (${details.join(', ')})` : ''
    const total = `${quantity} ${source(sourceCollectionId, linkFieldId)}${scope}`
    if (baseline) return `Значение отметки ${operator[baseline.operation]} ${total}`
    if (rollup.zeroFieldId) return `${total}, если сумма пуста и заполнено поле ${fieldLabel(rollup.zeroFieldId)} — ноль в его единице или валюте`
    return total
  }

  if ('aggregate' in calculation) return describeRollup(calculation)
  return describeTree(calculation, (node, grouped) => {
    const field = fields.get(node.fieldId)
    const computed = field?.computed
    const technical = computed && 'aggregate' in computed && computed.technicalFor ? computed : undefined
    const value = technical ? describeRollup(technical) : fieldLabel(node.fieldId)
    const text = node.via ? `${technical ? `(${value})` : value} ${source(field?.collectionId, node.via)}` : value
    return grouped && technical && !node.via ? `(${text})` : text
  })
}

export function describeWidgetFormula(tree: FormulaTree<NamedInput>, labels: ReadonlyMap<string, string>) {
  return describeTree(tree, node => quoted(labels.get(node.name) ?? node.name))
}

function describeTree<T extends Extract<FormulaNode, { op: 'field' }> | NamedInput>(
  tree: FormulaTree<T>, label: (node: T, grouped: boolean) => string,
) {
  function formula(node: FormulaTree<T>, grouped = false): string {
    switch (node.op) {
      case 'field':
      case 'input': return label(node, grouped)
      case 'value': {
        const value = formatCell(node.value, { type: 'decimal', unit: node.unit })
        return grouped && value.startsWith('−') ? `(${value})` : value
      }
      case 'round': {
        const precision = node.scale === 0 ? 'целого' : `${node.scale} ${node.scale === 1 ? 'знака' : 'знаков'} после запятой`
        return `Округлить (${formula(node.value)}) до ${precision}`
      }
      case 'firstOf': {
        const text = node.items.map(item => formula(item, item.op === 'firstOf')).join(', если пусто — ')
        return grouped ? `(${text})` : text
      }
      default: {
        const text = `${formula(node.left, true)} ${operator[node.op]} ${formula(node.right, true)}`
        return grouped ? `(${text})` : text
      }
    }
  }

  return formula(tree)
}
