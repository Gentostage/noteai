import type { ArithmeticOp } from '../fields'
import type { FormulaInput, FormulaTree, NamedInput } from '../formula'

export type FormulaLeaf = Extract<FormulaInput, { op: 'field' | 'previous' }> | NamedInput
type Value = Extract<FormulaTree<never>, { op: 'value' }>
type Place = { op: ArithmeticOp, side: 'left' | 'right' } | { op: 'firstOf' } | { op: 'round' }

export const precedence = { add: 1, subtract: 1, multiply: 2, divide: 2 } satisfies Record<ArithmeticOp, number>

export function isArithmetic(op: FormulaTree<FormulaLeaf>['op']): op is ArithmeticOp {
  return Object.hasOwn(precedence, op)
}

function grouped(op: FormulaTree<FormulaLeaf>['op'], place: Place | undefined, explain: boolean) {
  if (!place) return false
  if (place.op === 'round') return false
  if (place.op === 'firstOf') return explain && op === 'firstOf'
  if (explain) return true
  return isArithmetic(op) && (precedence[op] < precedence[place.op]
    || precedence[op] === precedence[place.op] && place.side === 'right')
}

export function renderFormulaTree<T extends FormulaLeaf, R>(tree: FormulaTree<T>, render: {
  explain?: boolean
  leaf: (node: T, grouped: boolean) => R
  value: (node: Value, grouped: boolean) => R
  round: (value: R, scale: number) => R
  firstOf: (items: R[]) => R
  arithmetic: (op: ArithmeticOp, left: R, right: R) => R
  parentheses: (value: R) => R
}): R {
  function visit(node: FormulaTree<T>, place?: Place): R {
    const wrap = grouped(node.op, place, !!render.explain)
    switch (node.op) {
      case 'field':
      case 'previous':
      case 'input': return render.leaf(node, wrap)
      case 'value': return render.value(node, wrap)
      case 'round': return render.round(visit(node.value, { op: node.op }), node.scale)
      case 'firstOf': {
        const value = render.firstOf(node.items.map(item => visit(item, { op: node.op })))
        return wrap ? render.parentheses(value) : value
      }
      default: {
        const value = render.arithmetic(node.op, visit(node.left, { op: node.op, side: 'left' }),
          visit(node.right, { op: node.op, side: 'right' }))
        return wrap ? render.parentheses(value) : value
      }
    }
  }
  return visit(tree)
}
