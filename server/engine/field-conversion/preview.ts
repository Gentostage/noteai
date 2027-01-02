import { createHash, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { canConvertField, fieldConversionRequest, type FieldConversionPreview, type FieldConversionRequest } from '../../../shared/field-conversion'
import type { FieldValue } from '../../../shared/fields'
import { withTransaction, type Tx } from '../../db'
import type { Field } from '../../db/schema'
import { getCustomSection } from '../catalog'
import { EngineError, parse } from '../errors'
import { allowedAggregates } from '../field-types'
import { eventCatalog, type EventTable } from '../obligation-query'
import { destinations, nameKey, readCells, sourceLabels, titles } from './data'
import { checkConversionDependencies } from './dependencies'
import { convertValue } from './values'

type Tables = Map<string, EventTable>

function replacement(tables: Tables, request: FieldConversionRequest) {
  const { collectionId, fieldId, type, targetCollectionId } = request
  const field = tables.get(collectionId)?.fields.get(fieldId)
  if (!field) throw new EngineError('NOT_FOUND', 'Столбец не найден в этой таблице.')
  if (field.computed || !canConvertField(field.type, type)) {
    throw new EngineError('VALIDATION', 'Этот перевод недоступен. Для другого расчёта измените формулу или добавьте столбец.')
  }
  const bothNumeric = (type === 'integer' || type === 'decimal') && (field.type === 'integer' || field.type === 'decimal')
  const after: Field = {
    ...field, type, version: field.version + 1,
    unit: bothNumeric ? field.unit : null,
    targetCollectionId: type === 'link' ? targetCollectionId ?? randomUUID() : null,
    aggregates: bothNumeric ? field.aggregates : allowedAggregates(type),
  }
  return { field, after }
}

async function dependencyReason(tx: Tx, field: Field, after: Field, timeZone: string, now: Date) {
  try {
    await checkConversionDependencies(tx, field, after, timeZone, now)
  }
  catch (error) {
    if (error instanceof EngineError && error.code === 'DEPENDENCY') return error.message
    throw error
  }
}

export async function planConversion(tx: Tx, request: FieldConversionRequest, timeZone: string, now: Date) {
  const { sectionId, collectionId, type, currency, targetCollectionId } = request
  await getCustomSection(tx, sectionId)
  const tables = await eventCatalog(tx, sectionId)
  const { field, after } = replacement(tables, request)
  const destination = await destinations(tx, tables, request)
  const labels = await sourceLabels(tx, tables, field)
  const rows = await readCells(tx, field)
  const failures: FieldConversionPreview['failed'] = []
  const warnings: string[] = []
  const values = new Map<string, FieldValue>()
  const created = new Map<string, string>()
  const matched = new Map<string, string[]>()
  const currencies = new Set<string>()
  const linked = new Map<string, string>()
  let duplicate = false
  let midnight = false
  let converted = 0
  let removed = 0

  for (const { id, deleted, value } of rows) {
    if (value === null) continue
    const label = typeof value === 'string' ? labels.get(value) : undefined
    if (field.type === 'link' && label && typeof value === 'string') {
      const key = nameKey(label)
      if (linked.has(key) && linked.get(key) !== value) duplicate = true
      linked.set(key, value)
    }
    if (typeof value === 'object') currencies.add(value.currency)
    let result = convertValue(value, field.type, type, { timeZone, currency, label })
    if (typeof result === 'string' && (type === 'link' || type === 'choice')) {
      const name = result.trim()
      const key = nameKey(name)
      const candidates = destination.names.get(key)
      if (!name || (type === 'choice' && name.length > 200)) result = null
      else if (candidates) {
        matched.set(key, candidates)
        result = candidates.length === 1 ? candidates[0]! : null
      }
      else {
        if (!created.has(key)) created.set(key, name)
        result = '#' + key
      }
    }
    values.set(id, result)
    if (typeof value === 'string' && !value.trim()) continue
    if (deleted) removed++
    if (result === null) {
      const text = convertValue(value, field.type, 'text', { timeZone, label })
      failures.push({ id, title: '', value: String(text ?? 'Без названия'), ...(deleted && { deleted }) })
    }
    else {
      converted++
      if (type === 'datetime' && typeof value === 'string' && !value.includes(':')) midnight = true
    }
  }

  if (failures.length) {
    const names = await titles(tx, tables, collectionId, true)
    for (const row of failures) row.title = names.get(row.id) ?? 'Без названия'
  }
  if ([field.targetCollectionId, targetCollectionId].some(id => id && tables.get(id)?.meta.excludeFromTotalsFieldId)) {
    warnings.push('Связь с этой таблицей влияет на исключение записей из итогов. После смены вида итог может измениться.')
  }
  if (duplicate) warnings.push('У разных связанных записей одинаковые названия. Вернуть различие можно только отменой.')
  if (field.type === 'datetime' && type === 'date') warnings.push('Останется местная дата. Время будет снято.')
  if (midnight) warnings.push('Даты без времени получат полночь в вашем часовом поясе.')

  let reason = await dependencyReason(tx, field, after, timeZone, now)
  if (field.required && rows.some(r => !r.deleted && values.get(r.id) == null)) {
    reason ??= `В обязательном столбце «${field.name}» останутся пустые значения. Исправьте их или снимите обязательность.`
  }
  if (currencies.size > 1 && (type === 'decimal' || type === 'integer')) {
    reason ??= 'В столбце несколько валют. Перед переводом в число оставьте одну валюту.'
  }
  if (type === 'choice' && created.size > 100) reason ??= 'Больше 100 вариантов. Сократите их число или выберите связь с таблицей.'
  if (type === 'link' && !targetCollectionId && [...tables.values()].some(t => nameKey(t.meta.name) === nameKey(field.name))) {
    reason ??= `Таблица «${field.name}» уже есть. Выберите её в списке или переименуйте столбец.`
  }
  reason ??= destination.reason
  if (created.size && destination.blocked) reason ??= destination.blocked

  // Даже добавление пустой строки меняет снимок. В связанном справочнике
  // сверяем именно ID совпадений для исходных названий, включая неоднозначные.
  const revision = createHash('sha256').update(JSON.stringify([
    field.id, field.version, type, currency, targetCollectionId, timeZone, rows, [...values], [...matched], [...created],
  ])).digest('hex')
  const preview = { expectedVersion: field.version, revision, converted, failed: failures, removed, created: [...created.values()], warnings, reason }
  return { field, after, rows, values, created, titleId: destination.titleId, newDirectory: targetCollectionId === null, preview }
}

export function previewFieldConversion(input: unknown, { pool, timeZone = 'UTC', now = new Date() }: {
  pool: Pool, timeZone?: string, now?: Date,
}): Promise<FieldConversionPreview> {
  const request = parse(fieldConversionRequest, input)
  return withTransaction(pool, async (tx, schemaVersion) => {
    const { preview } = await planConversion(tx, request, timeZone, now)
    return { ...preview, schemaVersion }
  }, 'read')
}
