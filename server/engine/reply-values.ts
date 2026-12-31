import type { Pool } from 'pg'
import type { ChatScope } from '../../shared/chat'
import { formatCell } from '../../shared/format'
import type { CellValue } from '../../shared/model'
import { querySchema } from '../../shared/query'
import { selectRecordLabels, transferLabel } from '../../shared/record-labels'
import { withTransaction } from '../db'
import { EngineError } from './errors'
import { eventCatalog } from './obligation-query'
import { executeQueryBatch } from './query/batch'
import { queryCalendar } from './query/filters'
import { chatAccess, scopeViolation } from './scope'

export async function readReplyValues(
  pairs: { recordId: string, fieldId: string }[],
  { pool, scope, timeZone, now }: { pool: Pool, scope: ChatScope, timeZone: string, now: Date },
): Promise<string[]> {
  return withTransaction(pool, async (tx) => {
    const access = await chatAccess(tx, scope)
    if (!access || access.entryArea) scopeViolation()
    const tables = await eventCatalog(tx, access.sectionId ?? undefined)
    const all = [...tables.values()]
    const fields = all.flatMap(table => [...table.fields.values()])
    const fieldsById = new Map(fields.map(field => [field.id, field]))
    const catalog = { collections: all.map(table => table.meta), fields }
    const calendar = { ...queryCalendar(timeZone, now), page: { tables, catalog } }
    const requested = pairs.map(({ recordId, fieldId }, index) => {
      const field = fieldsById.get(fieldId.toLowerCase())
      if (!field) throw new EngineError('NOT_FOUND', 'Столбец недоступен для чтения.')
      if (!field.computed) throw new EngineError('VALIDATION', 'Укажите вычисляемый столбец.')
      return { index, recordId: recordId.toLowerCase(), field }
    })

    const jobs = [...Map.groupBy(requested, ({ field }) => field.collectionId)].map(([collectionId, values]) => {
      const { meta, fields } = tables.get(collectionId)!
      const title = meta.titleFieldId ? fields.get(meta.titleFieldId) : undefined
      const labelFields = [...fields.values()].filter(field => !field.computed
        && (field.id === title?.id || ['text', 'link', 'choice'].includes(field.type)))
      const selected = new Set([...values.map(({ field }) => field.id), ...labelFields.map(field => field.id)])
      const recordIds = [...new Set(values.map(({ recordId }) => recordId))]
      const query = querySchema.parse({
        collectionId, recordIds, limit: recordIds.length,
        select: [...selected].map(fieldId => ({ key: fieldId, field: { fieldId } })),
      })
      const local = access.publishedIn(meta.sectionId)
      local.preload(catalog)
      return { query, access: local, values, meta, title, labelFields }
    })

    const results = await executeQueryBatch(tx, calendar, jobs)
    const lines = Array<string | null>(pairs.length).fill(null)
    for (const [i, { values, meta, title, labelFields }] of jobs.entries()) {
      const result = results[i]!
      if (result instanceof EngineError) throw result
      const rows = result.rows.flatMap<Record<string, CellValue> & { id: string }>(row =>
        typeof row.id === 'string' ? [{ ...row, id: row.id }] : [])
      const byId = new Map(rows.map(row => [row.id, row]))
      const labels = selectRecordLabels(rows, labelFields, meta.titleFieldId, meta.event?.labelFieldId)
      for (const { index, recordId, field } of values) {
        const row = byId.get(recordId)
        if (!row) throw new EngineError('NOT_FOUND', 'Запись не найдена в указанной таблице или удалена.')
        const value = row[field.id]
        if (value == null || value === '' || (Array.isArray(value) && !value.length)) continue
        if (typeof value === 'object' && 'error' in value) {
          throw new EngineError('VALIDATION', 'Не удалось прочитать значение вычисляемого столбца.')
        }
        const titleValue = title && row[title.id]
        const name = title && titleValue != null && (typeof titleValue !== 'string' || titleValue.trim())
          ? formatCell(titleValue, title, timeZone) : labels.get(recordId)?.text ?? 'Запись'
        const label = transferLabel(row, meta.event?.transfer) ?? name
        lines[index] = `${label} · ${field.name}: ${formatCell(value, field, timeZone)}`
      }
    }
    return lines.filter(line => line !== null)
  }, 'read')
}
