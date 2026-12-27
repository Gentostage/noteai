import { z } from 'zod'
import { arithmeticOp, decimalSchema, moneySchema, type ArithmeticOp, type Money } from './fields'

export type FieldNode = { op: 'field', fieldId: string, via?: string }
export type FormulaTree<T> = T
  | { op: 'value', value: string | number | Money, unit?: string }
  | { op: ArithmeticOp, left: FormulaTree<T>, right: FormulaTree<T> }
  | { op: 'firstOf', items: FormulaTree<T>[] }
  | { op: 'round', value: FormulaTree<T>, scale: number }

export type FormulaNode = FormulaTree<FieldNode>
// previous разворачивается в обычную ссылку внутри транзакции.
export type FormulaInput = FormulaTree<FieldNode | { op: 'previous' }>

export function formulaSchema(id: z.ZodType<string>) {
  const tree: z.ZodType<FormulaInput> = z.lazy(() => z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('previous') }),
    z.strictObject({ op: z.literal('field'), fieldId: id, via: id.optional() }),
    z.strictObject({
      op: z.literal('value'), value: z.union([decimalSchema, z.int32(), moneySchema]),
      unit: z.string().trim().min(1).max(64).optional(),
    }),
    z.strictObject({ op: arithmeticOp, left: tree, right: tree }),
    z.strictObject({ op: z.literal('firstOf'), items: z.array(tree).min(2).max(29) }),
    z.strictObject({ op: z.literal('round'), value: tree, scale: z.int().min(0).max(12) }),
  ]))
  // Ограничиваем дерево до рекурсивного разбора, включая заведомо неверный ввод.
  return z.unknown().refine(input => {
    let remaining = 30
    function fits(node: unknown, depth: number): boolean {
      if (--remaining < 0 || depth > 6) return false
      if (!node || typeof node !== 'object') return true
      if ('op' in node && node.op === 'round' && 'value' in node) return fits(node.value, depth + 1)
      if ('items' in node && Array.isArray(node.items) && !node.items.every(item => fits(item, depth + 1))) return false
      return (!('left' in node) || fits(node.left, depth + 1)) && (!('right' in node) || fits(node.right, depth + 1))
    }
    return fits(input, 1)
  }, 'В формуле допустимо до 6 уровней и 30 узлов.').pipe(tree)
}

export function formulaFields(node: FormulaNode): FieldNode[] {
  switch (node.op) {
    case 'field': return [node]
    case 'value': return []
    case 'round': return formulaFields(node.value)
    case 'firstOf': return node.items.flatMap(formulaFields)
    default: return [...formulaFields(node.left), ...formulaFields(node.right)]
  }
}
