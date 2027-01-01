import { sql } from 'drizzle-orm'
import type { Command } from '../../shared/commands'
import type { Change } from '../db/schema'
import { checkVersion, getCollection, getField, inUse, listFields } from './catalog'
import type { CommandContext } from './commands'
import { EngineError } from './errors'
import { column, table } from './names'

type TransferCommand = Extract<Command, { op: 'asTransfer' }>
const destinationFieldName = 'Куда'

function invalid(message: string, reason?: string): never {
  throw new EngineError('VALIDATION', message, {}, reason)
}

async function localField(
  ctx: CommandContext, collectionId: string, fieldId: string,
  argument: 'fromFieldId' | 'dateFieldId' | 'valueFieldId' | 'toFieldId' | 'titleFieldId',
) {
  await ctx.access?.field(fieldId, argument)
  const field = await getField(ctx.tx, fieldId)
  if (field.collectionId !== collectionId || field.computed) {
    const reason = argument === 'titleFieldId' ? 'commands[].newTargetName, нужно вводимое поле названия'
      : argument === 'toFieldId' ? undefined : `commands[].${argument}, нужен вводимый столбец нужной таблицы`
    invalid(`Для ${argument} выберите вводимый столбец нужной таблицы.`, reason)
  }
  return field
}

async function requireRecord(ctx: CommandContext, collectionId: string, recordId: string, argument: string) {
  await ctx.access?.record(collectionId, recordId, argument)
  if (!await inUse(ctx.tx, table(collectionId), sql`id = ${recordId}`)) {
    throw new EngineError('NOT_FOUND', 'Связанная запись не найдена или удалена.', { argument })
  }
}

export async function asTransfer(ctx: CommandContext, cmd: TransferCommand): Promise<Change[]> {
  if ((cmd.targetId === undefined) === (cmd.newTargetName === undefined)) {
    invalid('Укажите targetId или newTargetName.', cmd.targetId === undefined
      ? 'commands[].targetId, не задано назначение' : 'commands[].newTargetName, нельзя указать вместе с targetId')
  }
  const { tx, resolve, access } = ctx
  const collectionId = resolve(cmd.collectionId)
  const recordId = resolve(cmd.recordId)
  await access?.collection(collectionId)
  const collection = await getCollection(tx, collectionId)
  const { event } = collection
  const transfer = event?.transfer
  const from = await localField(ctx, collectionId, resolve(cmd.fromFieldId), 'fromFieldId')
  if (from.type !== 'link' || !from.targetCollectionId) {
    invalid('Для fromFieldId выберите исходную ссылку.', 'commands[].fromFieldId, нужна ссылка')
  }
  const ownerId = from.targetCollectionId
  await access?.collection(ownerId, 'fromFieldId')
  const owner = await getCollection(tx, ownerId)
  if (owner.sectionId !== collection.sectionId) {
    invalid('Обе таблицы должны принадлежать одному разделу.', 'commands[].fromFieldId, ссылка должна вести в тот же раздел')
  }

  const dateFieldId = cmd.dateFieldId ? resolve(cmd.dateFieldId) : event?.dateFieldId
  const valueFieldId = cmd.valueFieldId ? resolve(cmd.valueFieldId) : event?.valueFieldId
  if (!dateFieldId || !valueFieldId) {
    invalid('Укажите дату в dateFieldId и величину в valueFieldId.',
      !dateFieldId ? 'commands[].dateFieldId, не задана дата' : 'commands[].valueFieldId, не задана величина')
  }
  const date = await localField(ctx, collectionId, dateFieldId, 'dateFieldId')
  const value = await localField(ctx, collectionId, valueFieldId, 'valueFieldId')
  if (date.type !== 'date' && date.type !== 'datetime') {
    invalid('Для dateFieldId выберите дату или дату и время.', 'commands[].dateFieldId, нужна дата или дата и время')
  }
  if (!['integer', 'decimal', 'money'].includes(value.type)) {
    invalid('Для valueFieldId выберите числовой столбец.', 'commands[].valueFieldId, нужен числовой столбец')
  }
  const differentRole = event?.dateFieldId && event.dateFieldId !== date.id ? 'dateFieldId'
    : event?.valueFieldId && event.valueFieldId !== value.id ? 'valueFieldId'
      : transfer && transfer.fromFieldId !== from.id ? 'fromFieldId' : undefined
  if (differentRole) {
    invalid('Указанные роли отличаются от действующей настройки события.',
      `commands[].${differentRole}, отличается от настройки события`)
  }
  let toFieldId = transfer?.toFieldId
  if (toFieldId) {
    const to = await localField(ctx, collectionId, toFieldId, 'toFieldId')
    if (to.type !== 'link' || to.id === from.id || to.targetCollectionId !== ownerId) {
      invalid('Настройка направления должна указывать две разные ссылки в одну таблицу.')
    }
  }
  else if ((await listFields(tx, collectionId)).some(field => field.name.toLowerCase() === destinationFieldName.toLowerCase())) {
    invalid('Столбец «Куда» уже существует. Укажите его в настройке события, если он служит ссылкой назначения.')
  }

  await access?.record(collectionId, recordId)
  const { rows: [row] } = await tx.execute<{ version: number, source: string | null, destination: string | null, negative: boolean | null }>(sql`
    SELECT version, ${column(from.id)} AS source, ${toFieldId ? column(toFieldId) : sql`NULL::uuid`} AS destination,
      ${column(value.id)} < 0 AS negative
    FROM ${table(collectionId)} WHERE id = ${recordId} AND NOT deleted
  `)
  if (!row) throw new EngineError('NOT_FOUND', 'Запись не найдена или удалена.')
  if (!row.source || !row.negative) {
    invalid('Выберите запись с исходной ссылкой и отрицательной величиной.',
      'commands[].recordId, нужна строка с исходной ссылкой и отрицательной величиной')
  }
  await requireRecord(ctx, ownerId, row.source, 'fromFieldId')

  let targetId = cmd.targetId ? resolve(cmd.targetId) : row.destination
  let titleFieldId: string | undefined
  if (targetId) await requireRecord(ctx, ownerId, targetId, 'targetId')
  if (cmd.newTargetName) {
    if (!owner.titleFieldId) {
      invalid('У таблицы назначения должно быть текстовое поле названия.', 'commands[].newTargetName, нужно текстовое поле названия')
    }
    const title = await localField(ctx, ownerId, owner.titleFieldId, 'titleFieldId')
    if (title.type !== 'text') {
      invalid('У таблицы назначения должно быть текстовое поле названия.', 'commands[].newTargetName, нужно текстовое поле названия')
    }
    titleFieldId = title.id
    const nameMatches = sql`lower(btrim(${column(title.id)})) = lower(${cmd.newTargetName}::text)`
    if (targetId) {
      if (!await inUse(tx, table(ownerId), sql`id = ${targetId} AND ${nameMatches}`)) {
        throw new EngineError('CONFLICT', 'У записи уже есть другое назначение.')
      }
    }
    else if (await inUse(tx, table(ownerId), nameMatches)) {
      invalid('Такое название уже есть. Укажите targetId существующей записи.', 'commands[].newTargetName, название уже занято')
    }
  }
  if (targetId === row.source) {
    invalid('Исходная запись и назначение должны различаться.',
      cmd.targetId === undefined ? undefined : 'commands[].targetId, назначение совпадает с исходной записью')
  }
  if (row.destination && row.destination !== targetId) throw new EngineError('CONFLICT', 'У записи уже есть другое назначение.')

  let rollupId: string | undefined
  if (cmd.totalFieldId) {
    const id = resolve(cmd.totalFieldId)
    await access?.field(id, 'totalFieldId')
    const field = await getField(tx, id)
    const rollup = field.computed
    if (field.collectionId !== ownerId || !rollup || 'op' in rollup || rollup.aggregate !== 'sum'
      || rollup.sourceCollectionId !== collectionId || rollup.linkFieldId !== from.id || rollup.fieldId !== value.id) {
      invalid('Для totalFieldId выберите свод sum по исходной ссылке и величине этого события.',
        'commands[].totalFieldId, нужен свод суммы по исходной ссылке и величине')
    }
    if (!rollup.movements || rollup.timeline !== 'current') rollupId = id
  }

  const configure = !transfer || !event?.dateFieldId || !event.valueFieldId
  const changes: Change[] = []
  if (!row.destination || configure || rollupId) checkVersion({ id: recordId, version: row.version }, cmd.expectedVersion)
  if (!toFieldId) {
    const change = await ctx.run({ op: 'addField', collectionId, name: destinationFieldName, type: 'link', targetCollectionId: ownerId })
    changes.push(change)
    toFieldId = change.after.id
  }
  if (configure) {
    changes.push(await ctx.run({ op: 'setEvent', collectionId, event: {
      ...event, dateFieldId: date.id, valueFieldId: value.id, transfer: transfer ?? { fromFieldId: from.id, toFieldId },
    } }))
  }
  if (!targetId) {
    const change = await ctx.run({ op: 'createRecord', collectionId: ownerId, values: { [titleFieldId!]: cmd.newTargetName! } })
    changes.push(change)
    targetId = change.after.id
  }
  if (!row.destination) {
    changes.push(await ctx.run({ op: 'updateRecord', collectionId, recordId, expectedVersion: row.version, values: { [toFieldId]: targetId } }))
  }
  if (rollupId) changes.push(await ctx.run({ op: 'setRollupScope', fieldId: rollupId, movements: true, timeline: 'current' }))
  if (cmd.ref) ctx.bind(cmd.ref, targetId)
  return changes
}
