import { isDeepStrictEqual } from 'node:util'
import { sql } from 'drizzle-orm'
import type { Command, RollupField } from '../../shared/commands'
import type { EventSpec } from '../../shared/events'
import type { Tx } from '../db'
import type { Change, Field } from '../db/schema'
import { dependency, getCollection, getField, listFields } from './catalog'
import type { CommandContext } from './commands'
import { numericValue, originalValues, setCalculation, verifyValues } from './convert-to-computed'
import { EngineError } from './errors'
import { checkEventField } from './event-dependencies'
import { column, table } from './names'
import { validateComputedField } from './query'
import { checkQueryDependencies } from './query-dependencies'
import { writeRecord } from './records'

type Track = Extract<Command, { op: 'trackValue' }>
type Parts = NonNullable<EventSpec['parts']>

function invalid(message: string, reason: string): never {
  throw new EngineError('VALIDATION', message, {}, reason)
}

function trackedRollup(field: Field) {
  const definition = field.computed
  if (!definition || !('aggregate' in definition) || !definition.baseline || !definition.fieldId) {
    invalid('Для этого столбца сначала настройте вычисление от отметки через trackValue.',
      'commands[].fieldId, не настроено вычисление от отметки')
  }
  return { ...definition, baseline: definition.baseline, fieldId: definition.fieldId }
}

export async function markSource(tx: Tx, fieldId: string) {
  const field = await getField(tx, fieldId)
  // Выбор ветви формулы проверяется по итоговым данным всего плана.
  const source = field.computed && 'op' in field.computed
    ? (await listFields(tx, field.collectionId)).find(f => f.computed
        && 'aggregate' in f.computed && f.computed.technicalFor === field.id && f.computed.baseline)
    : field
  if (!source) {
    invalid('Значение считается из других данных. Вместо отметки запишите разницу действием.',
      'commands[].fieldId, формула не использует отметку')
  }
  return { source, rollup: trackedRollup(source) }
}

export async function markValue(ctx: CommandContext, cmd: Extract<Command, { op: 'markValue' }>) {
  const { tx, resolve, access, now } = ctx
  const { source, rollup } = await markSource(tx, resolve(cmd.fieldId))
  const { valueFieldId, atFieldId } = rollup.baseline
  const recordId = resolve(cmd.recordId)
  let at = cmd.at
  if (at === undefined) {
    // У повторного хода now может быть временем исходной фразы. Сравниваем
    // с часами БД и предыдущими вставками без потери микросекунд в JS Date.
    const { rows } = await tx.execute<{ at: string }>(sql`
      SELECT to_json(greatest(clock_timestamp(), ${now.toISOString()}::timestamptz, max(created_at))) AS at
      FROM ${table(rollup.sourceCollectionId)}
      WHERE NOT deleted AND ${column(rollup.linkFieldId)} = ${recordId}`)
    at = rows[0]!.at
  }
  else if (new Date(at) > now) {
    invalid('Отметка задаёт уже известное значение. Укажите момент не позже текущего.', 'commands[].at, момент позже текущего')
  }
  return writeRecord(tx, {
    collectionId: source.collectionId, recordId, expectedVersion: cmd.expectedVersion,
    values: { [valueFieldId]: cmd.value, [atFieldId]: at },
  }, resolve, access)
}

function subName(field: Field, suffix: string) {
  return Array.from(field.name).slice(0, 200 - suffix.length).join('').trimEnd() + suffix
}

// Значение и момент принадлежат самой записи. Журнал хранит технические шаги для
// проверки версий и отмены, в ленту попадёт одно изменение исходного столбца.
export async function trackValue(ctx: CommandContext, cmd: Track) {
  const { tx, resolve, access, timeZone, now } = ctx
  const field = await getField(tx, resolve(cmd.fieldId))
  const owner = await getCollection(tx, field.collectionId)
  const source = await getCollection(tx, resolve(cmd.sourceCollectionId))
  const link = await getField(tx, resolve(cmd.linkFieldId))
  if (owner.sectionId !== source.sectionId || link.collectionId !== source.id || link.targetCollectionId !== owner.id) {
    invalid('Укажите ссылку из таблицы событий на владельца значения в том же разделе.',
      'commands[].linkFieldId, нужна ссылка на владельца значения в том же разделе')
  }
  const old = source.event
  const dateFieldId = cmd.dateFieldId ? resolve(cmd.dateFieldId) : old?.dateFieldId
  const requested = cmd.valueFieldId ? resolve(cmd.valueFieldId) : old?.valueFieldId
  if (!dateFieldId || !requested) {
    invalid('Укажите dateFieldId и valueFieldId таблицы событий.',
      !dateFieldId ? 'commands[].dateFieldId, не задана дата' : 'commands[].valueFieldId, не задана величина')
  }
  const existingPart = !cmd.parts && old?.parts?.fieldIds.includes(requested)
  const valueFieldId = existingPart ? old!.valueFieldId! : requested
  if ((old?.dateFieldId && old.dateFieldId !== dateFieldId) || (old?.valueFieldId && old.valueFieldId !== valueFieldId)) {
    invalid('У таблицы событий уже настроены другие дата или величина. Сначала сверьте их в каталоге.',
      old?.dateFieldId && old.dateFieldId !== dateFieldId ? 'commands[].dateFieldId, отличается от настройки события'
        : 'commands[].valueFieldId, отличается от настройки события')
  }
  const value = await getField(tx, requested)
  if (value.collectionId !== source.id || value.computed || !['decimal', 'integer', 'money'].includes(field.type)
    || value.type !== field.type || value.unit !== field.unit) {
    invalid('Величина события и исходный столбец должны быть числовыми, одного типа и в одной единице.',
      'commands[].valueFieldId, нужен числовой столбец того же типа и единицы')
  }
  const changes: Change[] = []
  async function add(collectionId: string, name: string, type: Field['type'], unit?: string | null) {
    const change = await ctx.run({ op: 'addField', collectionId, name, type, unit: unit ?? undefined })
    changes.push(change)
    return change.after.id
  }
  async function partsForTracking(config: NonNullable<Track['parts']>): Promise<Parts> {
    const { names, rateFieldId, divisor, scale } = config
    if (rateFieldId && (!divisor || divisor.startsWith('-') || !/[1-9]/.test(divisor))) {
      invalid('Для оценки укажите положительный divisor.', 'commands[].parts.divisor, нужен положительный делитель')
    }
    if (!rateFieldId && (divisor !== undefined || scale !== undefined)) {
      invalid('Для оценки укажите rateFieldId.', 'commands[].parts.rateFieldId, нужен столбец коэффициента')
    }
    if (!old?.parts && field.computed) {
      invalid('Столбец уже вычисляется без указанной разбивки.', 'commands[].parts, столбец уже вычисляется без разбивки')
    }
    const parts = old?.parts
    let fieldIds = parts?.fieldIds
    if (fieldIds) {
      const current = new Map((await listFields(tx, source.id)).map(f => [f.id, f.name]))
      if (fieldIds.length !== 2 || fieldIds.some((id, i) => current.get(id) !== names[i])) {
        invalid('В таблице уже есть другая разбивка. Используйте её названия в исходном порядке.',
          'commands[].parts.names, не совпадают с существующей разбивкой')
      }
    }
    else {
      fieldIds = [
        await add(source.id, names[0], field.type, field.unit),
        await add(source.id, names[1], field.type, field.unit),
      ]
    }
    const estimate = rateFieldId && divisor ? {
      flagFieldId: parts?.estimate?.flagFieldId ?? await add(source.id, subName(field, ', оценка'), 'boolean'),
      linkFieldId: link.id, baseFieldId: field.id, rateFieldId: resolve(rateFieldId), divisor, scale: scale ?? 2,
    } : undefined
    if (parts?.estimate && !isDeepStrictEqual(parts.estimate, estimate)) {
      invalid('У существующих частей другая оценка. Проверьте столбцы, делитель и точность.',
        'commands[].parts, оценка не совпадает с существующей')
    }
    return { ...parts, fieldIds, ...(estimate && { estimate }) }
  }

  const parts = cmd.parts ? await partsForTracking(cmd.parts) : old?.parts
  const event: EventSpec = { ...old, dateFieldId, valueFieldId, ...(parts && { parts }) }
  const member = cmd.parts ? parts!.fieldIds[1]! : requested
  function publish(valueId: string, atId: string) {
    if (!cmd.ref) return
    ctx.bind(cmd.ref + 'Value', valueId)
    ctx.bind(cmd.ref + 'At', atId)
    if (cmd.parts && parts) {
      ctx.bind(cmd.ref + 'First', parts.fieldIds[0]!)
      ctx.bind(cmd.ref + 'Second', parts.fieldIds[1]!)
      if (parts.estimate) ctx.bind(cmd.ref + 'Estimate', parts.estimate.flagFieldId)
    }
  }
  if (field.computed) {
    const current = field.computed
    const base = trackedRollup(field).baseline
    if (!('aggregate' in current) || current.sourceCollectionId !== source.id || current.linkFieldId !== link.id
      || current.fieldId !== member || base.operation !== cmd.operation || !!current.magnitude !== !!cmd.magnitude
      || !isDeepStrictEqual(old, event) || changes.length) {
      invalid('Столбец уже вычисляется по другим параметрам. Сверьте его описание в каталоге.',
        'commands[].fieldId, столбец уже вычисляется по другим параметрам')
    }
    publish(base.valueFieldId, base.atFieldId)
    return []
  }
  if (owner.titleFieldId === field.id) dependency('Сначала выберите другой столбец для названия записи.', field.id)
  await checkEventField(tx, field.id)
  await checkQueryDependencies(tx, 'conversion', field.id, undefined, access)
  const original = await originalValues(tx, field, timeZone, false)
  const baseId = await add(owner.id, subName(field, ', отметка'), field.type, field.unit)
  const atId = await add(owner.id, subName(field, ', на момент'), 'datetime')
  if (!isDeepStrictEqual(event, old)) changes.push(await ctx.run({ op: 'setEvent', collectionId: source.id, event }))
  const computed: RollupField = {
    sourceCollectionId: source.id, linkFieldId: link.id, fieldId: member, filters: [],
    aggregate: 'sum', timeline: 'current', movements: false, magnitude: cmd.magnitude, zeroFieldId: baseId,
    baseline: { valueFieldId: baseId, atFieldId: atId, operation: cmd.operation },
  }
  await validateComputedField(tx, owner.id, computed, access?.publishedIn(owner.sectionId))
  for (const { id, value, currency, instant } of original) {
    if (value === null) continue
    changes.push(await writeRecord(tx, {
      collectionId: owner.id, recordId: id,
      values: { [baseId]: numericValue(field.type, value, currency), [atId]: instant },
    }, resolve, access))
  }
  for (const change of changes) Object.assign(change.after, { setupStep: true })
  changes.push(await setCalculation(tx, field, computed, []))
  await verifyValues(tx, field, original, timeZone, now)
  publish(baseId, atId)
  return changes
}
