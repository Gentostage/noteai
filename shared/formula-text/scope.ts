import { readFormulaCompletions } from './parse'
import { Completion, FormulaReader } from './reader'
import { FormulaTextError, type FormulaCompletions, type FormulaDocument, type FormulaScope } from './types'

export { recordHint, recordHints } from './names'

export function formulaCompletions(doc: FormulaDocument, at: number, scope: FormulaScope): FormulaCompletions {
  const cursor = Math.max(0, Math.min(doc.text.length, at))
  if (doc.refs.some(ref => ref.kind === 'block' && ref.from < cursor && ref.to > cursor)) {
    return { from: cursor, to: cursor, items: [] }
  }
  try {
    readFormulaCompletions(new FormulaReader(doc, cursor), scope)
  }
  catch (error) {
    if (error instanceof Completion) return error.result
    if (!(error instanceof FormulaTextError)) throw error
    const { from, to, choices } = error.problem
    if (choices && cursor >= from && cursor <= to) return { from, to, items: choices }
  }
  return { from: cursor, to: cursor, items: [] }
}
