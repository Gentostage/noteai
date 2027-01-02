import { sql } from 'drizzle-orm'
import type { EventSpec } from '../../shared/events'
import type { CellValue } from '../../shared/model'
import { querySchema } from '../../shared/query'
import type { Tx } from '../db'
import type { Change, Field } from '../db/schema'
import { checkVersion, getField } from './catalog'
import { EngineError } from './errors'
import { column, currencyColumn, table } from './names'
import { executeQuery } from './query'
import { throughNow, type QueryCalendar } from './query/events'
import { patchRecordSet, readRecordSnapshots, writeRecord } from './records'
import type { ChatAccess } from './scope'

type Estimate = NonNullable<NonNullable<EventSpec['parts']>['estimate']>
type Candidate = {
  id: string, version: number, owner: string, total: string, currency: string | null,
  date: string, at: string, createdAt: string,
}
type CandidateRow = Omit<Candidate, 'owner' | 'total' | 'date' | 'at'> & {
  owner: string | null, total: string | null, date: string | null, at: string | null, future: boolean | null,
}

function sourceNumber(value: CellValue | undefined, currency: string | null) {
  if (typeof value === 'string' || typeof value === 'number') return value
  if (value && typeof value === 'object' && 'amount' in value && value.currency === currency) return value.amount
  throw new EngineError('VALIDATION', 'Для оценки укажите исходное значение в нужной валюте и коэффициент либо задайте подтверждённые части.')
}

export async function refreshEstimates(
  tx: Tx, collectionId: string, fields: Map<string, Field>, event: EventSpec, spec: Estimate,
  calendar: QueryCalendar, batches: Change[][], access: ChatAccess | undefined, sectionId: string, recordBatch = false,
) {
  const [first, second] = event.parts!.fieldIds as [string, string]
  const total = fields.get(event.valueFieldId!)!
  const date = fields.get(event.dateFieldId!)!
  const ownerTable = fields.get(spec.linkFieldId)!.targetCollectionId!
  const currency = total.type === 'money' ? currencyColumn(total.id) : sql`NULL::text`
  const actionDate = column(date.id)
  const actionInstant = date.type === 'date' ? sql`${actionDate}::timestamp AT TIME ZONE ${calendar.timeZone}` : actionDate
  const future = sql`${actionDate} > ${throughNow(date.type, calendar)}`
  const { rows } = await tx.execute<CandidateRow>(sql`
    SELECT id, version, ${column(spec.linkFieldId)} AS owner, abs(${column(total.id)})::text AS total,
      ${currency} AS currency, ${future} AS future, to_json(${actionDate}) AS date,
      to_json(${actionInstant}) AS at, to_json(created_at) AS "createdAt"
    FROM ${table(collectionId)}
    WHERE NOT deleted AND ${column(spec.flagFieldId)} IS TRUE
      AND (${future} OR (${column(first)} IS NULL AND ${column(second)} IS NULL))
    ORDER BY ${actionDate}, created_at, id`)
  if (!rows.length) return
  const completed: Candidate[] = []
  const upcoming: Candidate[] = []
  for (const { owner, total, date, at, future, ...row } of rows) {
    if (!owner || total === null || !date || !at || future === null) {
      throw new EngineError('VALIDATION', 'Для оценки нужны дата, ссылка и общая величина.')
    }
    const candidate = { ...row, owner, total, date, at }
    if (future) upcoming.push(candidate)
    else completed.push(candidate)
  }

  const currentChanges = new Map(batches.flat().filter(c => c.kind === 'record' && c.parentId === collectionId)
    .map(c => [c.after.id, c]))
  function journalEstimate(updated: Change) {
    const prior = currentChanges.get(updated.after.id)
    if (prior) prior.after = { ...prior.after, ...updated.after }
    else {
      Object.assign(updated.after, { estimateRefresh: true })
      batches.at(-1)!.push(updated)
    }
  }
  const local = access?.publishedIn(sectionId)
  async function recalculate(candidates: Candidate[], calendar: QueryCalendar) {
    if (!candidates.length) return
    const bases = new Map<string, Record<string, CellValue>>()
    const ids = [...new Set(candidates.map(row => row.owner))]
    for (let offset = 0; offset < ids.length; offset += 1000) {
      const records = await executeQuery(tx, querySchema.parse({
        collectionId: ownerTable, recordIds: ids.slice(offset, offset + 1000), limit: 1000,
        select: [{ key: 'base', field: { fieldId: spec.baseFieldId } }, { key: 'rate', field: { fieldId: spec.rateFieldId } }],
      }), calendar, local)
      for (const record of records.rows) bases.set(String(record.id), record)
    }
    const input = candidates.map(({ owner, total, currency, id }) => {
      const record = bases.get(owner)
      return { id, total, basis: sourceNumber(record?.base, currency), factor: sourceNumber(record?.rate, null) }
    })
    const calculated = await tx.execute<{ id: string, part: string, rest: string }>(sql`
      WITH values_to_apply AS (
        SELECT id, total, round(basis * factor / ${spec.divisor}::numeric, ${spec.scale}::int) AS part
        FROM jsonb_to_recordset(${JSON.stringify(input)}::jsonb) AS x(id uuid, total numeric, basis numeric, factor numeric)
      )
      SELECT e.id, part::text, (total - part)::text AS rest
      FROM values_to_apply v JOIN ${table(collectionId)} e ON e.id = v.id
      WHERE e.${column(first)} IS DISTINCT FROM part OR e.${column(second)} IS DISTINCT FROM total - part
      ORDER BY e.id`)
    const byId = new Map(candidates.map(r => [r.id, r]))
    function update({ id, part, rest }: (typeof calculated.rows)[number]) {
      if (part.startsWith('-') || rest.startsWith('-')) {
        throw new EngineError('VALIDATION', 'Оценка за пределами общей величины. Уточните разбивку.')
      }
      if (access?.sectionId === null) {
        throw new EngineError('SECTION_REQUIRED', 'Для пересчёта существующих оценок откройте чат раздела.', { sectionId })
      }
      const { version, currency } = byId.get(id)!
      const asValue = (amount: string) => currency ? { amount, currency } : amount
      return { recordId: id, expectedVersion: version, values: { [first]: asValue(part), [second]: asValue(rest) } }
    }
    if (recordBatch && !access && calculated.rows.length > 1) {
      const updates = calculated.rows.map(update)
      const active = [...fields.values()]
      const snapshots = await readRecordSnapshots(tx, collectionId, active, updates.map(row => row.recordId))
      const before = updates.map(({ recordId, expectedVersion }) => {
        const row = snapshots.get(recordId)
        if (!row || row.deleted) throw new EngineError('NOT_FOUND', 'Запись удалена.', { recordId })
        checkVersion(row, expectedVersion)
        return row
      })
      const changes = await patchRecordSet(tx, collectionId, active, before, updates.map(({ recordId, values }) => ({
        recordId, cells: values, removed: false,
      })))
      for (const change of changes) journalEstimate(change)
      return
    }
    for (const row of calculated.rows) journalEstimate(await writeRecord(tx, { collectionId, ...update(row) }, undefined, local))
  }

  const base = (await getField(tx, spec.baseFieldId)).computed
  // Формула через другую таблицу может уже видеть всю величину новой строки,
  // хотя части ещё пусты. Нужна та же граница перед событием, что и для будущих.
  const formula = base && 'op' in base
  if (!formula) await recalculate(completed, calendar)
  if (ownerTable !== collectionId && !base) {
    await recalculate(upcoming, calendar)
    return
  }
  for (const candidate of formula ? [...completed, ...upcoming] : upcoming) {
    const { id, date: actionDate, at, createdAt } = candidate
    await recalculate([candidate], {
      ...calendar, before: { collectionId, dateFieldId: date.id, id, date: actionDate, at, createdAt },
    })
  }
}
