import type { RollupField } from '../commands'
import type { FormulaInput } from '../formula'
import type { Catalog } from '../model'
import type { WidgetFormulaBinding } from '../widgets'

export type ColumnExpression = { formula: FormulaInput, rollups?: Record<string, RollupField> }
export type FormulaRange = { from: number, to: number }
export type FormulaRef = FormulaRange & {
  kind: 'collection' | 'field' | 'record' | 'option' | 'block' | 'link' | 'input'
  id: string
}
export type FormulaDocument = { text: string, refs: FormulaRef[] }
export type FormulaRecord = { collectionId: string, id: string, name: string, detail?: string }
export type RecordLookup = { collectionId: string, name: string, id?: string }
export type FormulaScope = {
  catalog: Pick<Catalog, 'collections' | 'fields' | 'options'>
  sectionId: string
  currency: string
  records: FormulaRecord[]
  original?: WidgetFormulaBinding
  originalColumn?: ColumnExpression
  fieldId?: string
  collectionId?: string
}
export type FormulaHint = {
  label: string
  detail?: string
  insert: string
  ref?: Pick<FormulaRef, 'kind' | 'id'>
  cursor?: number
}
export type FormulaCompletions = FormulaRange & {
  items: FormulaHint[]
  search?: { collectionId: string, term: string }
}
export type FormulaProblem = FormulaRange & { message: string, choices?: FormulaHint[] }
export class FormulaTextError extends Error {
  constructor(readonly problem: FormulaProblem) {
    super(problem.message)
  }
}
