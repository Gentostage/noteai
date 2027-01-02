import type { FormulaTree } from '../formula'
import type { FieldMeta } from '../model'
import type { QueryField } from '../query'
import type { WidgetInput } from '../widgets'
import { sourceCollection, sourceMetric } from './input-shape'
import type { AvailableNames } from './names'
import type { FormulaLeaf } from './tree'
import type { Constant } from './values'

type Measure = { money: boolean, unit?: string }
const scalar: Measure = { money: false }

export function fieldMeasure(field: FieldMeta | undefined): Measure | undefined {
  if (field) return { money: field.type === 'money', ...(field.unit && { unit: field.unit }) }
}

export function inputMeasure(input: WidgetInput, names: AvailableNames): Measure | undefined {
  const collection = sourceCollection(input, names)
  if (!collection) return
  const fields = names.fields(collection, true)
  const resolve = (ref: QueryField) => {
    if (!ref.via) return fields.find(field => field.id === ref.fieldId)
    const target = names.collections.find(item => item.id === fields.find(field => field.id === ref.via)?.targetCollectionId)
    return target && names.fields(target, true).find(field => field.id === ref.fieldId)
  }
  if (input.kind === 'record') return fieldMeasure(fields.find(field => field.id === input.fieldId))
  const metric = sourceMetric(input)
  if (metric) return metric.op === 'count' || metric.op === 'relatedCount' ? scalar
    : fieldMeasure(resolve(metric.field))
  const ratio = input.query.ratios.find(item => item.key === input.key)
  if (ratio) {
    const numerator = sourceMetric({ ...input, key: ratio.numerator })
    const denominator = sourceMetric({ ...input, key: ratio.denominator })
    const money = numerator && 'field' in numerator && numerator.op !== 'count' && resolve(numerator.field)?.type === 'money'
    const byMoney = denominator && 'field' in denominator && denominator.op !== 'count' && resolve(denominator.field)?.type === 'money'
    return money && !byMoney ? { money: true } : scalar
  }
}

export function inferConstants<T extends FormulaLeaf>(
  root: FormulaTree<T>, currency: string, bare: WeakMap<Constant, number>, resolve: (leaf: T) => Measure | undefined,
  currencyAt?: number[],
) {
  type Node = FormulaTree<T>
  // Это подсказка единицы для литералов. Совместимость и результат проверяет движок.
  function measure(node: Node): Measure | undefined {
    switch (node.op) {
      case 'field':
      case 'previous':
      case 'input': return resolve(node)
      case 'value': return bare.has(node) ? undefined : { money: typeof node.value === 'object', unit: node.unit }
      case 'round': return measure(node.value)
      case 'firstOf': return node.items.map(measure).find(value => value !== undefined)
      case 'add':
      case 'subtract': return measure(node.left) ?? measure(node.right)
      case 'multiply': return measure(node.left)?.money ? measure(node.left)
        : measure(node.right)?.money ? measure(node.right)
          : { money: false, unit: measure(node.left)?.unit ?? measure(node.right)?.unit }
      case 'divide': {
        const right = measure(node.right)
        const left = measure(node.left)
        if (right?.money) return scalar
        if (right?.unit) return { money: !!left?.money }
        return left ?? scalar
      }
    }
  }

  function fill(node: Node, neighbor?: Measure): Node {
    switch (node.op) {
      case 'field':
      case 'previous':
      case 'input': return node
      case 'value': {
        const at = bare.get(node)
        if (!neighbor || at === undefined) return node
        if (neighbor.money) currencyAt?.push(at)
        const value = neighbor.money ? { amount: String(node.value), currency } : node.value
        return { ...node, value, ...(neighbor.unit && { unit: neighbor.unit }) }
      }
      case 'round': return { ...node, value: fill(node.value, neighbor) }
      case 'firstOf': {
        const common = measure(node) ?? neighbor
        return { ...node, items: node.items.map(item => fill(item, common)) }
      }
      case 'add':
      case 'subtract': return {
        ...node, left: fill(node.left, measure(node.right) ?? neighbor), right: fill(node.right, measure(node.left) ?? neighbor),
      }
      default: return { ...node, left: fill(node.left), right: fill(node.right) }
    }
  }
  return fill(root)
}
