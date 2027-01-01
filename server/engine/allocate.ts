import { sql } from 'drizzle-orm'
import type { Command } from '../../shared/commands'
import type { FieldValue } from '../../shared/fields'
import type { Change, Field } from '../db/schema'
import { getCollection, listFields } from './catalog'
import type { CommandContext } from './commands'
import { numericValue } from './convert-to-computed'
import { EngineError } from './errors'
import { funded, sourceRows, type FundedSchedule } from './obligation-data'
import { commonLabel, loadSchedules, progressRows, type Schedule } from './obligation-query'
import { throughNow, type QueryCalendar } from './query/events'
import { queryCalendar } from './query/filters'
import { writeRecord } from './records'

type Allocate = Extract<Command, { op: 'allocate' }>
type Values = Record<string, FieldValue>
type Share = {
  id: string, subject: string | null, owner: string | null, currency: string | null, date: string,
  compatible: boolean, future: boolean, positive: boolean, quantity: string, allocated: string, remaining: string,
}

function invalid(message: string, reason: string): never {
  throw new EngineError('VALIDATION', message, {}, reason)
}

function plannedDate({ date, actionDate }: Schedule, calendar: QueryCalendar) {
  if (date.type === actionDate.type) return sql`due`
  return actionDate.type === 'date'
    ? sql`(due AT TIME ZONE ${calendar.timeZone})::date`
    : sql`(due::timestamp AT TIME ZONE ${calendar.timeZone})`
}

// Выделенная доля равна части интервала данной цели, помещающейся в свободный объём.
// Порядок входного массива не влияет ни на размер долей, ни на порядок записи.
function distribution(schedule: FundedSchedule, schedules: Schedule[], sourceId: string, ids: string[], calendar: QueryCalendar) {
  const order = sql`due, priority NULLS LAST, id`
  const unit = schedule.value.type === 'money' ? sql`p.currency` : sql`${schedule.value.unit}::text`
  const sign = schedule.event.obligation.direction === 'negative' ? -1 : 1
  const date = plannedDate(schedule, calendar)
  return sql`WITH pending AS (
      SELECT p.*, src.owner, src.available AS free, src.unit IS NOT DISTINCT FROM ${unit} AS compatible
      FROM (${progressRows(schedule, calendar)}) p
      CROSS JOIN (${sourceRows(schedule, schedules)}) src
      WHERE src.id = ${sourceId} AND p.id IN (${sql.join(ids.map(id => sql`${id}::uuid`), sql`, `)})
    ), shares AS (
      SELECT *, greatest(0, least(available, free - coalesce(
        sum(available) OVER (ORDER BY ${order} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0))) AS portion
      FROM pending
    )
    SELECT id, subject, owner, currency, compatible, to_json(${date}) AS date,
      ${date} > ${throughNow(schedule.actionDate.type, calendar)} AS future, portion > 0 AS positive,
      trim_scale(portion * ${sign}::numeric)::text AS quantity, trim_scale(sum(portion) OVER ())::text AS allocated,
      trim_scale(free - sum(portion) OVER ())::text AS remaining
    FROM shares ORDER BY ${order}`
}

async function extraValues(ctx: CommandContext, fields: Map<string, Field>, input: Values, auto: Values) {
  const values: Values = {}
  for (const [key, raw] of Object.entries(input)) {
    const id = ctx.resolve(key)
    await ctx.access?.field(id, 'targets.values')
    const field = fields.get(id)
    if (!field || field.computed) {
      invalid('Выберите вводимый столбец исполнения.', 'commands[].targets[].values, нужен вводимый столбец исполнения')
    }
    const link = field.type === 'link' || field.type === 'choice'
    const value = link && typeof raw === 'string' ? ctx.resolve(raw) : raw
    await ctx.access?.value(field, value, 'targets.values')
    if (Object.hasOwn(auto, id) && (!link || auto[id] !== value)) {
      invalid('Срок, величину, объект и источник сервер берёт из обязательства и исходной строки. Не переопределяйте их в values.',
        'commands[].targets[].values, нельзя менять автоматически заполненный столбец')
    }
    if (Object.hasOwn(values, id)) invalid('Один столбец указан дважды.', 'commands[].targets[].values, столбец указан дважды')
    values[id] = value
  }
  return { ...values, ...auto }
}

export async function allocate(ctx: CommandContext, cmd: Allocate): Promise<Change[]> {
  const { tx, resolve, access, timeZone, now } = ctx
  const collectionId = resolve(cmd.collectionId)
  const sourceId = resolve(cmd.sourceId)
  const goals = await getCollection(tx, collectionId)
  const schedules = await loadSchedules(tx, goals.sectionId)
  const schedule = schedules.find(s => s.collectionId === collectionId)
  if (!schedule || !funded(schedule)) {
    invalid('Выберите таблицу обязательств и настройте ссылку на источник в sourceFieldId.',
      'commands[].collectionId, нужна таблица обязательств со ссылкой на источник')
  }
  const { link, source, actionEvent, actionDate, actionValue, origin } = schedule
  const targets = new Map(cmd.targets.map(target => [resolve(target.recordId), target]))
  if (targets.size !== cmd.targets.length) {
    invalid('Укажите каждое обязательство только один раз.', 'commands[].targets[].recordId, обязательство указано дважды')
  }
  await access?.record(origin.value.collectionId, sourceId, 'sourceId')
  for (const id of targets.keys()) await access?.record(collectionId, id, 'targets.recordId')
  const { rows } = await tx.execute<Share>(distribution(schedule, schedules, sourceId, [...targets.keys()], queryCalendar(timeZone, now)))
  if (rows.length !== targets.size) throw new EngineError('NOT_FOUND', 'Источник или одно из обязательств недоступно. Уточните ID строк.')
  if (rows.some(row => !row.compatible)) {
    invalid('У источника и всех выбранных обязательств должны совпадать единицы и валюта.',
      'commands[].targets[].recordId, единица или валюта отличается от источника')
  }
  if (rows.some(row => !row.future)) {
    invalid('Для распределения выберите будущие сроки. Уже выполненное запишите отдельным фактом со ссылкой на обязательство.',
      'commands[].targets[].recordId, нужен будущий срок')
  }
  const label = commonLabel(schedule)
  const fields = new Map((await listFields(tx, link.collectionId)).map(f => [f.id, f]))
  const changes: Change[] = []
  for (const row of rows) {
    const target = targets.get(row.id)!
    const auto: Values = {
      [actionDate.id]: row.date, [actionValue.id]: numericValue(actionValue.type, row.quantity, row.currency),
      [link.id]: row.id, [source.id]: sourceId,
    }
    if (label) auto[label.id] = row.subject
    if (origin.value.collectionId === link.collectionId && actionEvent.transfer) {
      auto[actionEvent.transfer.fromFieldId] = row.owner
      auto[actionEvent.transfer.toFieldId] = null
    }
    const values = await extraValues(ctx, fields, target.values ?? {}, auto)
    if (!row.positive) continue
    const change = await writeRecord(tx, { collectionId: link.collectionId, recordedAt: now.toISOString(), values }, resolve, access)
    if (target.ref) ctx.bind(target.ref, change.after.id)
    changes.push(change)
  }
  if (!changes.length) throw new EngineError('CONFLICT', 'У источника нет свободной величины или все выбранные обязательства уже покрыты.')
  const first = changes[0]!.after
  const summary = rows[0]!
  if ('values' in first) first.allocation = {
    sourceId, allocated: numericValue(actionValue.type, summary.allocated, summary.currency),
    remaining: numericValue(actionValue.type, summary.remaining, summary.currency),
  }
  return changes
}
