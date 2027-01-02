import { formatCell } from '../../../shared/format'
import type { QueryColumn, QueryResult } from '../../../shared/model'
import type { WidgetInput } from '../../../shared/widgets'
import type { Tx } from '../../db'
import type { Field } from '../../db/schema'
import { getCollection, listFields } from '../catalog'
import { EngineError } from '../errors'
import { eventCatalog } from '../obligation-query'
import { executeQuery, prepareQuery } from '../query'
import { isNumeric } from '../query/aggregates'
import { executeQueryBatch } from '../query/batch'
import type { QueryCalendar } from '../query/events'
import { isScopeViolation, type ChatAccess } from '../scope'

type RecordInput = Extract<WidgetInput, { kind: 'record' }> & {
  numeric?: boolean, allowMissing?: boolean, label?: boolean
}
type QueryInput = Extract<WidgetInput, { kind: 'query' }> & {
  allowExternal?: boolean, keepCellErrors?: boolean
}
export type InputRequest = (RecordInput | QueryInput) & { access: ChatAccess }
type LoadedInput = { result: QueryResult, record?: { fields: Map<string, Field>, label?: string }, count?: boolean }
type InputResult = LoadedInput | EngineError
type Job<T> = T & { access: ChatAccess, index: number }
type Selection = Job<RecordInput> & { selected: string | null, title: string | null }

export function isInputError(error: unknown): error is EngineError {
  return error instanceof EngineError && ['VALIDATION', 'NOT_FOUND', 'SCOPE_VIOLATION', 'INVALID_AGGREGATE', 'MIXED_CURRENCIES'].includes(error.code)
}

export async function preloadInputPage(tx: Tx, sections: string[], calendar: QueryCalendar) {
  if (!calendar.page) {
    const tables = await eventCatalog(tx, [...new Set(sections)])
    const all = [...tables.values()]
    const catalog = { collections: all.map(t => t.meta), fields: all.flatMap(t => [...t.fields.values()]) }
    calendar.page = { tables, catalog }
  }
  return calendar.page
}

async function selectRecords(
  tx: Tx, collectionId: string, slots: Selection[], fields: Map<string, Field>, calendar: QueryCalendar, output: InputResult[],
) {
  const { access } = slots[0]!
  const recordIds = [...new Set(slots.map(slot => slot.recordId))]
  const selected = new Set(slots.flatMap(({ selected, title }) => [selected, title].filter(id => id !== null)))
  let result: QueryResult
  try {
    result = await executeQuery(tx, {
      collectionId, recordIds, select: [...selected].map(fieldId => ({ key: fieldId, field: { fieldId } })),
      filters: [], groupBy: [], aggregates: [], ratios: [], orderBy: [], limit: recordIds.length,
    }, calendar, access)
  }
  catch (error) {
    if (!isInputError(error)) throw error
    // У одного расчёта может оказаться недоступный вход или несовместимый свод.
    // Если общий запрос отказал, сохраняем результаты соседних ячеек.
    if (slots.length === 1) {
      output[slots[0]!.index] = error
      return
    }
    const half = Math.floor(slots.length / 2)
    await selectRecords(tx, collectionId, slots.slice(0, half), fields, calendar, output)
    await selectRecords(tx, collectionId, slots.slice(half), fields, calendar, output)
    return
  }
  const rows = new Map(result.rows.map(row => [row.id, row]))
  const columns = new Map(result.columns.map(column => [column.key, column]))
  for (const { index, recordId, fieldId, selected, title, allowMissing } of slots) {
    const row = rows.get(recordId)
    if (!row && !allowMissing) {
      output[index] = new EngineError('NOT_FOUND', 'Запись не найдена в указанной таблице или удалена.', { collectionId, recordId })
      continue
    }
    const field = selected ? columns.get(selected) : undefined
    let value = field && row ? row[field.key] ?? null : null
    const column: QueryColumn = field && fieldId ? { ...field, key: 'value' } : { key: 'value', type: 'text' }
    if (!fieldId) value = field && value != null && value !== '' ? formatCell(value, field, calendar.timeZone) : 'Без названия'
    const titleColumn = title ? columns.get(title) : undefined
    const titleValue = title && row?.[title]
    const label = titleColumn && titleValue != null && titleValue !== '' ? formatCell(titleValue, titleColumn, calendar.timeZone) : undefined
    const computed = selected ? fields.get(selected)?.computed : undefined
    output[index] = {
      result: { columns: [column], rows: row ? [{ value }] : [] },
      record: { fields, label },
      count: !!computed && 'aggregate' in computed && computed.aggregate === 'count',
    }
  }
}

async function loadRecords(tx: Tx, slots: Job<RecordInput>[], calendar: QueryCalendar, output: InputResult[]) {
  const { access, collectionId } = slots[0]!
  let collection
  let fields
  try {
    await access.collection(collectionId)
    const source = calendar.page?.tables.get(collectionId)
    collection = source?.meta ?? await getCollection(tx, collectionId)
    fields = source?.fields ?? new Map((await listFields(tx, collectionId)).map(field => [field.id, field]))
  }
  catch (error) {
    if (!isInputError(error)) throw error
    for (const slot of slots) output[slot.index] = error
    return
  }
  const valid: Selection[] = []
  for (const slot of slots) {
    const selected = slot.fieldId ?? collection.titleFieldId
    try {
      if (slot.numeric && !slot.fieldId) {
        throw new EngineError('VALIDATION', 'Укажите числовой столбец записи.', {}, 'formula, нужно числовое поле')
      }
      if (selected) {
        await access.field(selected)
        const field = fields.get(selected)
        if (!field) {
          throw new EngineError('NOT_FOUND', 'Выберите действующий столбец указанной таблицы.', { collectionId, fieldId: selected })
        }
        if (slot.numeric && !isNumeric(field.type)) {
          throw new EngineError('VALIDATION', 'В формуле можно использовать только числовые столбцы.',
            { fieldId: selected }, 'formula, нужно числовое поле')
        }
      }
      const title = slot.label && collection.titleFieldId && fields.has(collection.titleFieldId) ? collection.titleFieldId : null
      if (title) await access.field(title)
      valid.push({ ...slot, selected, title })
    }
    catch (error) {
      if (!isInputError(error)) throw error
      output[slot.index] = error
    }
  }
  if (valid.length) await selectRecords(tx, collectionId, valid, fields, calendar, output)
}

async function loadQueries(tx: Tx, slots: Job<QueryInput>[], calendar: QueryCalendar, output: InputResult[]) {
  const groups = Map.groupBy(slots, slot => `${slot.access.sectionId}/${JSON.stringify(slot.query)}`)
  const requests = [...groups.values()].map(group => group[0]!)
  const batch = calendar.page ? await executeQueryBatch(tx, calendar, requests) : undefined
  let index = 0
  for (const group of groups.values()) {
    const { query, access } = group[0]!
    let result: QueryResult | EngineError
    try {
      result = batch?.[index] ?? await executeQuery(tx, query, calendar, access, { splitCurrencies: true })
      if (result instanceof EngineError && !isInputError(result)) throw result
    }
    catch (error) {
      if (!isInputError(error)) throw error
      result = error
    }
    index++
    let external: InputResult | undefined
    let mixed: QueryResult | undefined
    for (const slot of group) {
      if (result instanceof EngineError && isScopeViolation(result) && slot.allowExternal) {
        if (!external) {
          try { external = { result: await executeQuery(tx, query, calendar, undefined, { splitCurrencies: true }) } }
          catch (error) {
            if (!isInputError(error)) throw error
            external = error
          }
        }
        output[slot.index] = external instanceof EngineError ? external : checkKey(slot, external.result)
      }
      else if (result instanceof EngineError && result.code === 'MIXED_CURRENCIES' && slot.keepCellErrors) {
        if (!mixed) {
          // Отношение денежных агрегатов может вернуть ошибку до чтения строк.
          // План знает типы столбцов даже при пустом результате.
          const plan = await prepareQuery(tx, query, calendar, access, { splitCurrencies: true })
          const { columns } = await plan.finish([])
          const value = { error: 'MIXED_CURRENCIES' } as const
          mixed = { columns, rows: [Object.fromEntries(columns.map(({ key }) => [key, value]))] }
        }
        output[slot.index] = checkKey(slot, mixed)
      }
      else output[slot.index] = result instanceof EngineError ? result : checkKey(slot, result)
    }
  }
}

function checkKey({ key }: QueryInput, result: QueryResult): InputResult {
  if (!key || result.columns.some(column => column.key === key)) return { result }
  return new EngineError('VALIDATION', `Укажите ключ столбца, который возвращает запрос. Ключ «${key}» отсутствует.`,
    {}, 'commands[].bindings, ключ столбца отсутствует в результате запроса')
}

export async function loadInputs(tx: Tx, inputs: InputRequest[], calendar: QueryCalendar): Promise<InputResult[]> {
  const queries: Job<QueryInput>[] = []
  const records = new Map<string, Job<RecordInput>[]>()
  for (const [index, input] of inputs.entries()) {
    if (input.kind === 'query') queries.push({ ...input, index })
    else {
      const key = `${input.access.sectionId}/${input.collectionId}`
      const group = records.get(key) ?? []
      group.push({ ...input, index })
      records.set(key, group)
    }
  }
  const output: InputResult[] = []
  await loadQueries(tx, queries, calendar, output)
  for (const slots of records.values()) await loadRecords(tx, slots, calendar, output)
  return output
}
