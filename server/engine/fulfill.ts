import { sql } from 'drizzle-orm'
import type { Command } from '../../shared/commands'
import type { EventSpec } from '../../shared/events'
import type { FieldValue } from '../../shared/fields'
import type { Change, Field } from '../db/schema'
import { checkVersion, getCollection, inUse, listFields } from './catalog'
import type { CommandContext } from './commands'
import { numericValue } from './convert-to-computed'
import { EngineError, parse } from './errors'
import { fieldTypes } from './field-types'
import { table } from './names'
import { loadSchedules, reservedActions, type Schedule } from './obligation-query'
import { throughNow } from './query/events'
import { queryCalendar } from './query/filters'
import { readRecord, writeRecord } from './records'

type Fulfill = Extract<Command, { op: 'fulfill' }>
type Values = Record<string, FieldValue>
type ValueParameter = 'values' | 'remainderValues'

function invalid(message: string, reason?: string): never {
  throw new EngineError('VALIDATION', message, {}, reason)
}

function fixedFields(schedules: Schedule[]) {
  const fixed = new Set<string>()
  for (const { link, source, actionDate, actionValue, actionLabel, actionEvent } of schedules) {
    const ids = [link.id, source?.id, actionDate.id, actionValue.id, actionEvent.transfer?.fromFieldId,
      actionEvent.transfer?.toFieldId, actionEvent.parts?.estimate?.linkFieldId]
    if (actionLabel?.type === 'link' || actionLabel?.type === 'choice') ids.push(actionLabel.id)
    for (const id of ids) if (id) fixed.add(id)
  }
  return fixed
}

async function resolveValues(ctx: CommandContext, fields: Map<string, Field>, fixed: Set<string>, input: Values | undefined, arg: ValueParameter) {
  const values: Values = {}
  for (const [key, value] of Object.entries(input ?? {})) {
    const id = ctx.resolve(key)
    await ctx.access?.field(id, arg)
    const field = fields.get(id)
    if (!field) throw new EngineError('NOT_FOUND', 'Поле недоступно в этой таблице.', { fieldId: id })
    if (field.computed || fixed.has(id)) {
      invalid('Дата, величина и связи исполнения задаются по исходной строке и параметрам команды.',
        `commands[].${arg}, нельзя напрямую менять этот столбец исполнения`)
    }
    if (Object.hasOwn(values, id)) invalid('Одно поле указано дважды.', `commands[].${arg}, поле указано дважды`)
    const resolved = typeof value === 'string' && (field.type === 'link' || field.type === 'choice') ? ctx.resolve(value) : value
    await ctx.access?.value(field, resolved, arg)
    values[id] = resolved
  }
  return values
}

function numeric(field: Field, input: FieldValue | undefined, validationPath?: 'commands[].amount') {
  const value = parse(fieldTypes[field.type].schema, input, { field: field.id, type: field.type, validationPath })
  if (typeof value === 'number' || typeof value === 'string') return { amount: value, currency: null }
  if (value && typeof value === 'object') return value
  invalid('Укажите числовую величину исполнения.')
}

function withParts(parts: EventSpec['parts'], previous: Values, values: Values, amountChanged: boolean, arg: ValueParameter) {
  if (!parts) return values
  const { fieldIds, estimate } = parts
  const flag = estimate?.flagFieldId
  const wasEstimated = flag !== undefined && previous[flag] === true
  const estimated = flag !== undefined && (Object.hasOwn(values, flag) ? values[flag] === true : wasEstimated)
  if (fieldIds.some(id => Object.hasOwn(values, id))) {
    const complete = fieldIds.every(id => values[id] != null)
    if (!complete && (amountChanged || wasEstimated)) {
      invalid('Укажите все части исполнения явно.', `commands[].${arg}, нужно указать все части исполнения`)
    }
    return complete && flag ? { ...values, [flag]: false } : values
  }
  if ((amountChanged && !wasEstimated && fieldIds.some(id => previous[id] != null)) || (wasEstimated && !estimated)) {
    invalid('Укажите подтверждённое разбиение каждой получившейся строки.',
      `commands[].${arg}, нужна подтверждённая разбивка`)
  }
  return estimated ? { ...values, ...Object.fromEntries(fieldIds.map(id => [id, null])) } : values
}

export async function fulfill(ctx: CommandContext, cmd: Fulfill): Promise<Change[]> {
  const { tx, resolve, access, timeZone, now } = ctx
  const collectionId = resolve(cmd.collectionId)
  const recordId = resolve(cmd.recordId)
  await access?.collection(collectionId)
  await access?.record(collectionId, recordId)
  const collection = await getCollection(tx, collectionId)
  const schedules = (await loadSchedules(tx, collection.sectionId)).filter(schedule => schedule.link.collectionId === collectionId)
  if (!schedules.length) {
    invalid('Для таблицы не настроена связь исполнения с обязательством.',
      'commands[].collectionId, нужна настройка связи с обязательством')
  }

  const fields = await listFields(tx, collectionId)
  const byId = new Map(fields.map(field => [field.id, field]))
  const fixed = fixedFields(schedules)
  const values = await resolveValues(ctx, byId, fixed, cmd.values, 'values')
  const remainderValues = await resolveValues(ctx, byId, fixed, cmd.remainderValues, 'remainderValues')
  const original = await readRecord(tx, collectionId, recordId, fields)
  checkVersion(original, cmd.expectedVersion)
  const linked = schedules.filter(schedule => typeof original.values[schedule.link.id] === 'string' &&
    !schedule.shared?.directLinks.some(id => original.values[id] != null))
  if (linked.length !== 1) {
    invalid('Для исполнения выберите строку, связанную с одним обязательством.',
      'commands[].recordId, нужно одно связанное обязательство')
  }
  const schedule = linked[0]!
  const { actionDate, actionValue, actionEvent, link, shared } = schedule
  const targetId = link.targetCollectionId!
  const calendar = queryCalendar(timeZone, now)
  const transfer = shared && actionEvent.transfer && original.values[actionEvent.transfer.toFieldId] ? actionEvent.transfer : undefined
  let obligationId = original.values[link.id] as string
  if (transfer) {
    const [reserved] = (await tx.execute<{ subject: string }>(sql`
      SELECT subject FROM (${reservedActions(schedule, calendar)}) r WHERE r.id = ${recordId}`)).rows
    if (!reserved) {
      invalid('Перемещение не резервирует срок. Проверьте дату, связь с объектом, направление и единицу.',
        'commands[].recordId, перемещение не резервирует срок')
    }
    obligationId = reserved.subject
  }
  await access?.record(targetId, obligationId, 'linkFieldId')
  if (!await inUse(tx, table(targetId), sql`id = ${obligationId}`)) {
    throw new EngineError('NOT_FOUND', 'Связанная запись не найдена или удалена.', { recordId: obligationId })
  }

  const plannedDate = parse(fieldTypes[actionDate.type].schema, original.values[actionDate.id], { field: actionDate.id, type: actionDate.type })
  const today = throughNow(actionDate.type, calendar)
  const dateType = actionDate.type === 'date' ? sql`date` : sql`timestamptz`
  const date = cmd.date === undefined ? today : sql`${parse(fieldTypes[actionDate.type].schema, cmd.date, 'commands[].date')}::${dateType}`
  const planned = numeric(actionValue, original.values[actionValue.id])
  const confirmed = cmd.amount === undefined ? undefined : numeric(actionValue, cmd.amount, 'commands[].amount')
  if (confirmed && confirmed.currency !== planned.currency) {
    invalid('Валюта исполнения должна совпадать с валютой исходной строки.', 'commands[].amount, неверная валюта')
  }
  const result = (await tx.execute<{
    future: boolean, dateAllowed: boolean, date: string, validAmount: boolean, partial: boolean, larger: boolean, done: string, rest: string,
  }>(sql`
    WITH inputs AS (
      SELECT ${planned.amount}::numeric AS scheduled, ${confirmed?.amount ?? null}::numeric AS requested
    ), quantities AS (
      SELECT scheduled, coalesce(requested, abs(scheduled)) AS done FROM inputs
    )
    SELECT ${plannedDate}::${dateType} > ${today} AS future, ${date} <= ${today} AS "dateAllowed", to_json(${date}) AS date,
      done > 0 AND scheduled <> 0 AS "validAmount", done < abs(scheduled) AS partial, done > abs(scheduled) AS larger,
      trim_scale(sign(scheduled) * done)::text AS done,
      trim_scale(sign(scheduled) * (abs(scheduled) - done))::text AS rest
    FROM quantities`)).rows[0]!
  if (!result.future) throw new EngineError('CONFLICT', 'Срок этой строки уже наступил. Подтверждение доступно для будущей строки.', { recordId })
  if (!result.dateAllowed) {
    invalid('Дата подтверждения должна быть не позже текущего момента.', 'commands[].date, дата позже текущего момента')
  }
  if (!result.validAmount || (result.larger && !shared)) {
    invalid(
      shared ? 'Нужны ненулевое плановое значение и положительная величина исполнения.'
        : 'Величина исполнения должна быть положительной и не превышать исходную величину по модулю.',
      confirmed ? 'commands[].amount, недопустимая величина исполнения' : 'commands[].recordId, нужна ненулевая плановая величина',
    )
  }
  if (!result.partial && cmd.remainderValues !== undefined) {
    invalid('Поля остатка задаются при частичном исполнении.', 'commands[].remainderValues, допустимы только при частичном исполнении')
  }

  const amountChanged = result.partial || result.larger
  if (transfer && amountChanged) {
    // У второй стороны может быть другая единица. Перенос всей полученной
    // величины или потери и в факт, и в остаток удвоил бы её.
    for (const id of [transfer.receivedFieldId, transfer.lossFieldId]) {
      if (!id || original.values[id] == null) continue
      if (!Object.hasOwn(values, id) || (result.partial && !Object.hasOwn(remainderValues, id))) {
        invalid('При изменении величины перемещения уточните полученную величину и потери в values, при частичном исполнении также в remainderValues.',
          Object.hasOwn(values, id) ? 'commands[].remainderValues, нужны полученная величина и потери'
            : 'commands[].values, нужны полученная величина и потери')
      }
    }
  }
  const confirmedValues = withParts(actionEvent.parts, original.values, values, amountChanged, 'values')
  const remainder = result.partial ? withParts(actionEvent.parts, original.values, remainderValues, true, 'remainderValues') : undefined
  const signedValue = (amount: string) => numericValue(actionValue.type, amount, planned.currency)
  const change = await writeRecord(tx, {
    collectionId, recordId, expectedVersion: original.version,
    values: { ...confirmedValues, [actionDate.id]: result.date, ...(amountChanged && { [actionValue.id]: signedValue(result.done) }) },
  }, resolve, access)
  if (!remainder) return [change]
  return [change, await writeRecord(tx, {
    collectionId, values: { ...original.values, ...remainder, [actionValue.id]: signedValue(result.rest) },
  }, resolve, access)]
}
