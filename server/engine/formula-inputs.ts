import type { ComputedField } from '../../shared/commands'
import type { ArithmeticOp } from '../../shared/fields'
import { formulaFields } from '../../shared/formula'
import type { Tx } from '../db'
import type { Field } from '../db/schema'
import { EngineError } from './errors'
import { validateComputedField } from './query'
import type { ChatAccess } from './scope'

export function resultFitsField(field: Field, result: Awaited<ReturnType<typeof validateComputedField>>) {
  const number = (type: Field['type']) => type === 'integer' || type === 'decimal'
  const formula = field.computed && 'op' in field.computed
  const typeMatches = result.type === field.type || (formula && number(result.type) && number(field.type))
  const unitMatches = (result.unit ?? null) === field.unit || ('previousMovement' in result && field.unit === null)
  return typeMatches && unitMatches
}

// Прежний вход после правки нужен только журналу. Если архивная формула
// всё ещё его использует, при восстановлении нужны оба определения.
export function retainedFields(columns: Field[]) {
  const used = new Set(columns.flatMap(({ computed }) =>
    computed && 'op' in computed ? formulaFields(computed).map(ref => ref.fieldId) : [],
  ))
  return columns.filter(({ id, archived, computed }) =>
    !archived || !computed || !('technicalRole' in computed) || computed.technicalRole !== 'input' || used.has(id),
  )
}

// Миграция 0015 меняет только каталог. Снимки в журнале сохраняют исходный формат.
export function savedDefinition(value: ComputedField | { op: ArithmeticOp, leftFieldId: string, rightFieldId: string }): ComputedField {
  if (!('leftFieldId' in value)) return value
  return { op: value.op, left: { op: 'field', fieldId: value.leftFieldId }, right: { op: 'field', fieldId: value.rightFieldId } }
}

export async function checkFormulaRestore(tx: Tx, field: Field, access?: ChatAccess) {
  if (!field.computed) return
  const definition = savedDefinition(field.computed)
  try {
    const result = await validateComputedField(tx, field.collectionId, definition, access, field.id)
    if (!resultFitsField(field, result)) {
      throw new EngineError('CONFLICT', 'Вид или единица столбца не подходят для прежней формулы. Сначала верните их.')
    }
  }
  catch (error) {
    if (!('op' in definition) && definition.technicalRole !== 'input') throw error
    if (!(error instanceof EngineError) || !['VALIDATION', 'INVALID_AGGREGATE', 'NOT_FOUND'].includes(error.code)) throw error
    throw new EngineError('CONFLICT', 'Источник прежней формулы изменился. Сначала верните исходный вид столбца.')
  }
}
