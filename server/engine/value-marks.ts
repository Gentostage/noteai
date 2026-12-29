import { sql } from 'drizzle-orm'
import type { Plan } from '../../shared/commands'
import { querySchema } from '../../shared/query'
import type { Change, RecordSnapshot } from '../db/schema'
import { getCollection, getField } from './catalog'
import type { CommandContext } from './commands'
import { EngineError } from './errors'
import { column, table } from './names'
import { executeQuery } from './query'
import { afterMark, throughNow, type QueryCalendar } from './query/events'
import { queryCalendar } from './query/filters'
import { markSource } from './track-value'

type Source = Awaited<ReturnType<typeof markSource>>

// Берём первое «до» и последнее «после». Промежуточные изменения одной
// строки могут отменять друг друга, в том числе при автоматической разбивке.
function changedActions(changes: Change[], collectionId: string) {
  const rows = new Map<string, { before: RecordSnapshot | null, after: RecordSnapshot }>()
  for (const { kind, parentId, before, after } of changes) {
    if (kind !== 'record' || parentId !== collectionId || !('values' in after)) continue
    const saved = rows.get(after.id)
    if (saved) saved.after = after
    else rows.set(after.id, { before: before && 'values' in before ? before : null, after })
  }
  return rows
}

async function checkActions(
  ctx: CommandContext, { source, rollup }: Source, owners: Set<string>, changes: Change[], calendar: QueryCalendar,
) {
  const { sourceCollectionId, linkFieldId, fieldId, baseline, magnitude } = rollup
  const actions = changedActions(changes, sourceCollectionId)
  if (!actions.size) return
  const events = await getCollection(ctx.tx, sourceCollectionId)
  const date = await getField(ctx.tx, events.event!.dateFieldId!)
  const inputs = []
  for (const { before, after } of actions.values()) {
    for (const row of [before, after]) {
      if (!row || row.deleted) continue
      const owner = row.values[linkFieldId]
      const value = row.values[fieldId]
      if (typeof owner !== 'string' || !owners.has(owner) || value == null) continue
      inputs.push({
        id: row.id, owner, moment: row.values[date.id], weight: row === before ? -1 : 1,
        amount: typeof value === 'object' ? value.amount : value,
        currency: typeof value === 'object' ? value.currency : null,
      })
    }
  }
  if (!inputs.length) return
  // Считаем только разницу, внесённую планом после итоговой отметки.
  // created_at неизменен и доступен в таблице даже у удалённой строки.
  const after = afterMark(date.type, sql`v.moment`, sql`e.created_at`, sql`o.${column(baseline.atFieldId)}`, calendar.timeZone)
  // В запоздалом ходе время исходной фразы может предшествовать самой отметке.
  const until = throughNow(date.type, calendar, sql`greatest(${calendar.now}::timestamptz, statement_timestamp())`)
  const { rows } = await ctx.tx.execute<{ owner: string }>(sql`
    SELECT v.owner
    FROM jsonb_to_recordset(${JSON.stringify(inputs)}::jsonb) AS v(
      id uuid, owner uuid, moment ${date.type === 'date' ? sql`date` : sql`timestamptz`},
      weight integer, amount numeric, currency text)
    JOIN ${table(sourceCollectionId)} e ON e.id = v.id
    JOIN ${table(source.collectionId)} o ON o.id = v.owner AND NOT o.deleted
    WHERE ${after} AND v.moment <= ${until}
    GROUP BY v.owner, v.currency
    HAVING sum(v.weight * ${magnitude ? sql`abs(v.amount)` : sql`v.amount`}) <> 0
    LIMIT 1`)
  if (rows[0]) throw new EngineError('VALIDATION',
    'Двойной учёт: действие этого плана меняет текущее значение после отметки. Оставьте либо отметку, либо действие. '
    + 'Если известен итог после действия, сначала действие, потом отметка без at. '
    + 'Для полного закрытия запишите одно действие без отметки. При разбивке учитываемая часть равна текущему значению, остаток перенесите в другую часть.',
    { fieldId: rollup.technicalFor ?? source.id, recordId: rows[0].owner })
}

export async function finishValueMarks(ctx: CommandContext, commands: Plan, changes: Change[]) {
  const marks = commands.filter(command => command.op === 'markValue')
  if (!marks.length) return
  const calendar = queryCalendar(ctx.timeZone, ctx.now)
  for (const [fieldId, group] of Map.groupBy(marks, mark => ctx.resolve(mark.fieldId))) {
    const owners = new Set(group.map(mark => ctx.resolve(mark.recordId)))
    const target = await markSource(ctx.tx, fieldId)
    const { source, rollup: { technicalFor } } = target
    if (technicalFor) {
      const ids = [...owners]
      for (let offset = 0; offset < ids.length; offset += 1000) {
        await executeQuery(ctx.tx, querySchema.parse({
          collectionId: source.collectionId, recordIds: ids.slice(offset, offset + 1000), limit: 1000,
          select: [{ key: 'value', field: { fieldId: technicalFor } }, { key: 'previous', field: { fieldId: source.id } }],
        }), calendar, ctx.access, { requireInput: { fieldId: technicalFor, inputId: source.id } })
      }
    }
    await checkActions(ctx, target, owners, changes, calendar)
  }
}
