import { sql, type SQL } from 'drizzle-orm'
import type { Tx } from '../db'
import { EngineError } from './errors'
import { column, currencyColumn, table } from './names'
import { ambiguousTransfers, commonLabel, progressRows, type Schedule } from './obligation-query'
import { incomingValue, type QueryCalendar } from './query/events'

export type FundedSchedule = Schedule & Required<Pick<Schedule, 'origin' | 'source'>>
export function funded(schedule: Schedule): schedule is FundedSchedule {
  return !!schedule.source && !!schedule.origin
}

// Один источник может питать несколько таблиц. Каждую ссылку учитываем один раз,
// независимо от числа видов обязательств, доступных в этой таблице.
export function sourceRows({ origin }: FundedSchedule, schedules: Schedule[]) {
  const { event, value, received } = origin
  const uses = new Map<string, SQL>()
  for (const action of schedules) {
    if (action.source?.targetCollectionId !== value.collectionId) continue
    const id = action.source.id
    uses.set(id, sql`SELECT ${column(id)} AS source_id, abs(${column(action.actionValue.id)}::numeric) AS used
      FROM ${table(action.link.collectionId)} WHERE NOT deleted AND ${column(id)} IS NOT NULL`)
  }
  const transfer = event.transfer
  const amount = sql`s.${column(value.id)}::numeric`
  const to = transfer ? sql`s.${column(transfer.toFieldId)}` : sql`NULL::uuid`
  const owner = transfer ? sql`coalesce(${to}, s.${column(transfer.fromFieldId)})` : to
  const other = received ? sql`s.${column(received.id)}` : sql`NULL::numeric`
  const loss = transfer?.lossFieldId ? sql`coalesce(s.${column(transfer.lossFieldId)}, 0)::numeric` : sql`0`
  const total = sql`CASE WHEN ${to} IS NULL THEN ${amount} ELSE ${incomingValue(amount, other, loss)} END`
  const unit = (field: typeof value) => field.type === 'money' ? sql`s.${currencyColumn(field.id)}` : sql`${field.unit}::text`
  return sql`SELECT s.id, ${total} AS total, ${total} - coalesce(used, 0) AS available, ${owner} AS owner,
      CASE WHEN ${other} IS NULL THEN ${unit(value)} ELSE ${unit(received ?? value)} END AS unit
    FROM ${table(value.collectionId)} s
    LEFT JOIN (SELECT source_id, sum(used) AS used FROM (
      ${sql.join([...uses.values()], sql` UNION ALL `)}
    ) uses GROUP BY source_id) allocated ON allocated.source_id = s.id
    WHERE NOT s.deleted`
}

function invalidActions(schedule: Schedule, all: Schedule[]) {
  const { actionDate, actionValue, link, source, value, actionEvent, event } = schedule
  const peers = all.filter(s => !s.shared && s.link.collectionId === link.collectionId)
  const amount = sql`a.${column(actionValue.id)}`
  const label = commonLabel(schedule)
  const goal = sql`a.${column(link.id)}`
  const invalid = [
    sql`p.id IS NULL`, sql`a.${column(actionDate.id)} IS NULL`, sql`${amount} IS NULL`,
    event.obligation.direction === 'negative' ? sql`${amount} >= 0` : sql`${amount} <= 0`,
  ]
  if (value.type === 'money') invalid.push(sql`a.${currencyColumn(actionValue.id)} IS DISTINCT FROM p.${currencyColumn(value.id)}`)
  if (label) invalid.push(sql`a.${column(label.id)} IS DISTINCT FROM p.${column(schedule.label!.id)}`)
  for (const peer of peers) {
    if (peer !== schedule) invalid.push(sql`a.${column(peer.link.id)} IS NOT NULL`)
    if (peer.source && peer.source.id !== source?.id) invalid.push(sql`a.${column(peer.source.id)} IS NOT NULL`)
  }
  let joins = sql``
  let orphan = sql`false`
  if (funded(schedule)) {
    const sourceId = sql`a.${column(schedule.source.id)}`
    const unit = value.type === 'money' ? sql`a.${currencyColumn(actionValue.id)}` : sql`${value.unit}::text`
    joins = sql`LEFT JOIN (${sourceRows(schedule, all)}) src ON src.id = ${sourceId}`
    const checks = [sql`src.id IS NULL`, sql`src.available IS NULL`, sql`src.available < 0`, sql`src.unit IS DISTINCT FROM ${unit}`]
    if (schedule.origin.value.collectionId === link.collectionId) {
      checks.push(sql`src.id = a.id`)
      if (actionEvent.transfer) checks.push(sql`a.${column(actionEvent.transfer.fromFieldId)} IS DISTINCT FROM src.owner`)
    }
    invalid.push(sql`(${sourceId} IS NOT NULL AND (${sql.join(checks, sql` OR `)}))`)
    const missing = peers.filter(s => s.source?.id === source!.id).map(s => sql`a.${column(s.link.id)} IS NULL`)
    orphan = sql`${sourceId} IS NOT NULL AND ${sql.join(missing, sql` AND `)}`
  }
  return sql`SELECT a.id FROM ${table(link.collectionId)} a
    LEFT JOIN ${table(schedule.collectionId)} p ON p.id = ${goal} AND NOT p.deleted ${joins}
    WHERE NOT a.deleted AND ((${orphan}) OR (${goal} IS NOT NULL AND (${sql.join(invalid, sql` OR `)})))`
}

export async function invalidDeadline(tx: Tx, collectionId: string, date: string, object: string, value: string) {
  const [issue] = (await tx.execute<{ id: string }>(sql`
    SELECT id FROM ${table(collectionId)}
    WHERE NOT deleted AND (${column(date)} IS NULL OR ${column(object)} IS NULL
      OR ${column(value)} IS NULL OR ${column(value)} <= 0) LIMIT 1`)).rows
  return issue
}

// Одни и те же ограничения для распределения, ручной записи, изменения норм и отмены.
export async function validateSchedules(tx: Tx, schedules: Schedule[], calendar: QueryCalendar) {
  for (const schedule of schedules) {
    if (schedule.shared) {
      const { date, value, collectionId, shared } = schedule
      const issue = await invalidDeadline(tx, collectionId, date.id, shared.object.id, value.id)
      if (issue) throw new EngineError('VALIDATION', 'У каждого срока укажите дату, объект и положительную норму.', { recordId: issue.id })
      if (shared.movement) {
        const [row] = (await tx.execute<{ id: string }>(ambiguousTransfers(schedule, calendar))).rows
        if (row) throw new EngineError('VALIDATION',
          'Неясно, какая сторона перемещения связана с объектом срока. Свяжите с ним ровно одного участника. Для постороннего перемещения уберите ссылку на объект.',
          { collectionId: schedule.link.collectionId, recordId: row.id })
      }
      continue
    }
    const [violation] = (await tx.execute<{ id: string, goal: boolean }>(sql`
      SELECT id, true AS goal FROM (${progressRows(schedule, calendar)}) p
        WHERE due IS NULL OR total IS NULL OR total <= 0 OR available < 0
      UNION ALL SELECT id, false FROM (${invalidActions(schedule, schedules)}) a
      LIMIT 1`)).rows
    if (violation) throw new EngineError('VALIDATION', violation.goal
      ? 'Нужны срок и положительная норма. Выполненное вместе с резервом не должно превышать норму.'
      : 'Проверьте срок, знак, единицу и связи исполнения. Выберите одно обязательство. Общий объём не должен превышать доступную величину источника.',
    { recordId: violation.id })
  }
}
