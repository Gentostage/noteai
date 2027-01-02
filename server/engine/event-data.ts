import { and, eq, inArray, isNotNull, sql, type SQL } from 'drizzle-orm'
import type { EventSpec } from '../../shared/events'
import type { Tx } from '../db'
import { collections, sections, type Change, type Field } from '../db/schema'
import { listFields } from './catalog'
import { EngineError } from './errors'
import { refreshEstimates } from './event-estimates'
import { column, currencyColumn, table } from './names'
import { validateSchedules } from './obligation-data'
import { loadSchedules } from './obligation-query'
import { queryCalendar } from './query/filters'
import { isTableLayoutChange, type ChatAccess } from './scope'

type Test = { fails: SQL, hint: string }
type FieldMap = Map<string, Field>
const col = (id: string) => sql`e.${column(id)}`
const unit = (id: string) => sql`e.${currencyColumn(id)}`

function checkDirections(transfer: NonNullable<EventSpec['transfer']>, value: Field, fields: FieldMap, tests: Test[]) {
  const { fromFieldId, toFieldId, receivedFieldId, lossFieldId, unitFieldId } = transfer
  const from = col(fromFieldId)
  const to = col(toFieldId)
  const total = col(value.id)
  const received = receivedFieldId ? col(receivedFieldId) : sql`NULL::numeric`
  const loss = lossFieldId ? col(lossFieldId) : sql`NULL::numeric`
  const transferred = sql`${to} IS NOT NULL`
  const money = value.type === 'money'
  const originalUnit = money ? unit(value.id) : sql`${value.unit}::text`
  const resultUnit = receivedFieldId
    ? money ? unit(receivedFieldId) : sql`${fields.get(receivedFieldId)!.unit}::text`
    : originalUnit
  let different = money
    ? sql`${received} IS NOT NULL AND ${originalUnit} IS DISTINCT FROM ${resultUnit}`
    : sql`${originalUnit} IS DISTINCT FROM ${resultUnit}`
  let joins = sql``
  if (unitFieldId) {
    const target = table(fields.get(fromFieldId)!.targetCollectionId!)
    joins = sql`LEFT JOIN ${target} src ON src.id = ${from} LEFT JOIN ${target} dest ON dest.id = ${to}`
    const a = sql`NULLIF(trim(src.${column(unitFieldId)}), '')`
    const b = sql`NULLIF(trim(dest.${column(unitFieldId)}), '')`
    different = sql`${a} IS DISTINCT FROM ${b}`
    tests.push({
      fails: sql`(${transferred} AND (${a} IS NULL OR ${b} IS NULL))
        OR (${total} IS NOT NULL AND ${a} IS NOT NULL AND ${originalUnit} IS NOT NULL AND ${a} <> ${originalUnit})
        OR (${received} IS NOT NULL AND ${b} IS NOT NULL AND ${resultUnit} IS NOT NULL AND ${b} <> ${resultUnit})`,
      hint: 'Уточните единицы обоих объектов и укажите величины в соответствующих единицах.',
    })
  }
  tests.push({
    fails: sql`(${transferred} AND (${from} IS NULL OR ${from} = ${to} OR ${total} IS NULL OR ${total} >= 0))
      OR (${to} IS NULL AND (${received} IS NOT NULL OR ${loss} IS NOT NULL))`,
    hint: 'Для перемещения укажите разные объекты, откуда и куда, и отрицательную исходную величину.',
  }, {
    fails: sql`${transferred} AND ((${different}) AND ${received} IS NULL OR ${received} <= 0)`,
    hint: 'При разных единицах явно укажите положительную полученную величину. Не подбирайте её самостоятельно.',
  }, {
    fails: sql`${transferred} AND (${loss} < 0 OR ${loss} >= -${total}::numeric
      ${money && lossFieldId ? sql`OR (${loss} IS NOT NULL AND ${unit(lossFieldId)} IS DISTINCT FROM ${originalUnit})` : sql``}
      OR (NOT (${different}) AND ${received} IS NOT NULL AND ${received} + coalesce(${loss}, 0)::numeric <> -${total}::numeric))`,
    hint: 'В одинаковых единицах обе стороны должны совпасть. Разницу выделите отдельной частью в lossFieldId в исходной единице.',
  })
  return joins
}

function checkParts(parts: NonNullable<EventSpec['parts']>, value: Field, fields: FieldMap, tests: Test[]) {
  const total = col(value.id)
  const triggers = parts.fieldIds.map(id => sql`${col(id)} IS NOT NULL`)
  if (parts.requiredWhenFieldId) {
    const condition = fields.get(parts.requiredWhenFieldId)!
    triggers.push(condition.type === 'boolean' ? sql`${col(condition.id)} IS TRUE` : sql`${col(condition.id)} IS NOT NULL`)
  }
  if (parts.estimate) triggers.push(sql`${col(parts.estimate.flagFieldId)} IS TRUE`)
  const invalid = parts.fieldIds.map(id => sql`${col(id)} IS NULL OR ${col(id)} < 0
    ${value.type === 'money' ? sql`OR ${unit(id)} IS DISTINCT FROM ${unit(value.id)}` : sql``}`)
  const sum = sql.join(parts.fieldIds.map(id => sql`${col(id)}::numeric`), sql` + `)
  tests.push({
    fails: sql`(${sql.join(triggers, sql` OR `)}) AND (${total} IS NULL OR ${sql.join(invalid, sql` OR `)}
      OR ${sum} <> abs(${total}::numeric))`,
    hint: 'Укажите все части в одной единице и валюте с целым. Части неотрицательны, их сумма должна равняться модулю общей величины.',
  })
}

export async function validateEventRows(tx: Tx, id: string, event: EventSpec, fields: FieldMap) {
  if (!event.transfer && !event.parts) return
  const value = fields.get(event.valueFieldId!)!
  const tests: Test[] = []
  const joins = event.transfer ? checkDirections(event.transfer, value, fields, tests) : sql``
  if (event.parts) checkParts(event.parts, value, fields, tests)
  if (!tests.length) return
  const checks = tests.map(({ fails }, i) => sql`WHEN ${fails} THEN ${i}::int`)
  const { rows } = await tx.execute<{ id: string, issue: number }>(sql`
    SELECT id, issue FROM (
      SELECT e.id, CASE ${sql.join(checks, sql` `)} END AS issue
      FROM ${table(id)} e ${joins} WHERE NOT e.deleted
    ) violations WHERE issue IS NOT NULL LIMIT 1`)
  if (rows[0]) throw new EngineError('VALIDATION', tests[rows[0].issue]!.hint, { collectionId: id, recordId: rows[0].id })
}

// Проверяем конечное состояние. Несколько команд одного плана могут последовательно
// заполнить разные части одной строки или перенастроить её зависимости.
export async function finishEvents(tx: Tx, batches: Change[][], timeZone: string, now: Date, access?: ChatAccess, recordBatch = false) {
  const touched = new Set<string>()
  for (const change of batches.flat()) {
    const { kind, parentId, after } = change
    if (kind === 'record' && parentId) touched.add(parentId)
    if (kind === 'collection' && !isTableLayoutChange(change)) touched.add(after.id)
    if (kind === 'field' && 'collectionId' in after) touched.add(after.collectionId)
  }
  if (!touched.size) return
  const sectionIds = tx.select({ id: collections.sectionId }).from(collections).where(inArray(collections.id, [...touched]))
  const configured = await tx.select({ id: collections.id, event: collections.event, sectionId: collections.sectionId })
    .from(collections).innerJoin(sections, eq(sections.id, collections.sectionId))
    .where(and(eq(sections.archived, false), eq(collections.archived, false), isNotNull(collections.event),
      inArray(collections.sectionId, sectionIds)))
  for (const { id, event, sectionId } of configured) {
    if (!event || (!event.transfer && !event.parts)) continue
    const fields = new Map((await listFields(tx, id)).map(f => [f.id, f]))
    const estimate = event.parts?.estimate
    if (estimate) {
      await refreshEstimates(tx, id, fields, event, estimate, queryCalendar(timeZone, now), batches, access, sectionId, recordBatch)
    }
    if (touched.has(id) || (event.transfer?.unitFieldId && touched.has(fields.get(event.transfer.fromFieldId)!.targetCollectionId!))) {
      await validateEventRows(tx, id, event, fields)
    }
  }
  const active = configured.filter(c => c.event?.obligation).map(c => c.sectionId)
  if (active.length) await validateSchedules(tx, await loadSchedules(tx, [...new Set(active)]), queryCalendar(timeZone, now))
}
