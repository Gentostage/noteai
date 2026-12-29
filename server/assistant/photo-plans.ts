import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { and, eq, gt, inArray, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { ChangeDetail, ChatScope, PhotoPlan } from '../../shared/chat'
import type { Plan } from '../../shared/commands'
import type { FieldValue } from '../../shared/fields'
import { formatCell } from '../../shared/format'
import type { DataChange } from '../../shared/live'
import { db, withTransaction, type Tx } from '../db'
import { chats, messages, photoPlans, type Change, type Field } from '../db/schema'
import { applyPlan, type ChangeContext } from '../engine'
import { getCollection, listFields } from '../engine/catalog'
import { EngineError, parse } from '../engine/errors'
import { table } from '../engine/names'
import { referenceLabel } from '../engine/query/labels'
import { QuerySource } from '../engine/query/source'
import { runCommands } from '../engine/run-commands'
import { chatAccess } from '../engine/scope'

export type PhotoDraft = Pick<typeof photoPlans.$inferSelect, 'sourceId' | 'commands' | 'schemaVersion' | 'details' | 'fingerprint'>
type Context = ChangeContext & { scope: ChatScope, messageId: string }

// Карточка строится из того, что записала бы БД, включая автоматически
// рассчитанные поля. При подтверждении сверяем и невидимые на экране версии.
async function describe(tx: Tx, changes: Change[], timeZone: string) {
  const versions = new Map<string, number>()
  const details: ChangeDetail[] = []
  const created = new Map(changes.filter(c => !c.before).map((c, i) => [c.after.id, '$' + i]))
  const cache = new Map<string, Awaited<ReturnType<typeof metadata>>>()
  async function metadata(id: string) {
    const collection = await getCollection(tx, id)
    return { collection, source: new QuerySource(tx, collection), fields: await listFields(tx, id) }
  }
  async function display(source: QuerySource, field: Field, value: FieldValue | undefined) {
    if (typeof value !== 'string' || (field.type !== 'link' && field.type !== 'choice')) {
      return formatCell(value, field, timeZone)
    }
    const target = field.targetCollectionId
    const { label, joins } = await referenceLabel(source, sql`${value}::uuid`, 0, target ?? undefined)
    const version = target ? sql`(select version from ${table(target)} where id = ${value} and not deleted)` : sql`null`
    const { rows } = await tx.execute<{ label: string | null, version: number | null }>(sql`
      select ${label} as label, ${version} as version from (values (1)) x(n) ${sql.join(joins, sql` `)}
    `)
    const row = rows[0]!
    if (row.version && !created.has(value)) versions.set(value, row.version)
    return row.label || 'Без названия'
  }

  for (const { kind, parentId, before, after } of changes) {
    if (kind !== 'record' || !parentId || !('values' in after) || (before && !('values' in before))) {
      throw new EngineError('VALIDATION', 'На карточке можно предложить только изменения записей.')
    }
    const meta = cache.get(parentId) ?? await metadata(parentId)
    cache.set(parentId, meta)
    const { collection, source, fields } = meta
    const action = after.deleted ? 'Удалить из' : before ? 'Изменить в' : 'Добавить в'
    details.push({ label: action + ' «' + collection.name + '»' })
    for (const field of fields) {
      if (field.computed) continue
      const from = before?.values[field.id]
      const to = after.values[field.id]
      if (from == null && to == null) continue
      const next = await display(source, field, to)
      const value = before && !isDeepStrictEqual(from, to) ? await display(source, field, from) + ' → ' + next : next
      details.push({ label: field.name, value })
    }
  }
  // Номера создаваемых строк в пробном и настоящем планах различны.
  const snapshot = JSON.stringify([changes, details, [...versions]], (_, item) =>
    typeof item === 'string' ? created.get(item) ?? item : item)
  return { details, fingerprint: createHash('sha256').update(snapshot).digest('hex') }
}

class RollbackPreview extends Error {
  constructor(readonly draft: PhotoDraft) { super() }
}

export async function previewPhotoPlan(commands: Plan, sourceId: string, context: Context): Promise<PhotoDraft> {
  const { pool, timeZone = 'UTC', now = new Date(), expectedSchemaVersion } = context
  if (commands.some(c => !['createRecord', 'updateRecord', 'deleteRecord'].includes(c.op))) {
    throw new EngineError('VALIDATION', 'По фото допустимы только createRecord, updateRecord и deleteRecord. Настройку попросите отдельно.')
  }
  try {
    return await withTransaction(pool, async (tx, schemaVersion) => {
      const access = await chatAccess(tx, context.scope)
      await access!.message(context.messageId)
      if (expectedSchemaVersion !== undefined && schemaVersion !== expectedSchemaVersion) {
        throw new EngineError('CONFLICT', 'Схема изменилась. Перечитайте каталог.')
      }
      const { changes } = await runCommands(tx, commands, timeZone, now, access)
      const preview = await describe(tx, changes, timeZone)
      throw new RollbackPreview({ sourceId, schemaVersion, commands, ...preview })
    })
  }
  catch (error) {
    if (error instanceof RollbackPreview) return error.draft
    throw error
  }
}

// Вызывается под блокировкой чата. Действует только карточка последней реплики,
// в том числе если следующее сообщение уже стоит в очереди.
export async function postPhotoPlan(tx: Tx, message: { id: string, chatId: string, position: number }, draft: PhotoDraft) {
  const [later] = await tx.select({ id: messages.id }).from(messages)
    .where(and(eq(messages.chatId, message.chatId), eq(messages.role, 'user'), gt(messages.position, message.position))).limit(1)
  await tx.insert(photoPlans).values({ ...draft, messageId: message.id, status: later ? 'replaced' : 'pending' })
}

export async function replacePhotoPlan(tx: Tx, chatId: string) {
  const turns = tx.select({ id: messages.id }).from(messages).where(eq(messages.chatId, chatId))
  await tx.update(photoPlans).set({ status: 'replaced' })
    .where(and(eq(photoPlans.status, 'pending'), inArray(photoPlans.messageId, turns)))
}

const decision = z.strictObject({ id: z.uuid().toLowerCase(), decision: z.enum(['accept', 'decline']) })

export async function decidePhotoPlan(pool: Pool, timeZone: string, input: unknown,
  onCommit: (change: DataChange, turn?: { chatId: string, messageId: string }) => void) {
  const { id, decision: choice } = parse(decision, input)
  const database = db(pool)
  const [row] = await database.select({
    plan: photoPlans, chatId: chats.id, sectionId: chats.sectionId, text: messages.text,
  }).from(photoPlans).innerJoin(messages, eq(messages.id, photoPlans.messageId))
    .innerJoin(chats, eq(chats.id, messages.chatId)).where(eq(photoPlans.id, id))
  if (!row) throw new EngineError('NOT_FOUND', 'Карточка не найдена.')
  const { plan, chatId, sectionId, text } = row
  if (plan.status !== 'pending') return { status: plan.status }
  const pending = and(eq(photoPlans.id, id), eq(photoPlans.status, 'pending'))
  async function finish(status: PhotoPlan['status']) {
    const [changed] = await database.update(photoPlans).set({ status }).where(pending).returning({ id: photoPlans.id })
    if (changed) onCommit({ targets: ['chats'] })
    const [current] = await database.select({ status: photoPlans.status }).from(photoPlans).where(eq(photoPlans.id, id))
    return current!
  }
  if (choice === 'decline') return finish('declined')

  try {
    await applyPlan(plan.commands, {
      pool, timeZone, clientId: 'photo:' + id, source: text || 'Фото', expectedSchemaVersion: plan.schemaVersion,
      messageId: plan.messageId, scope: { chatId, sectionId },
      onCommit: change => onCommit({ ...change, targets: [...change.targets, 'chats'] }, { chatId, messageId: plan.messageId }),
    }, async (tx, phase, changes) => {
      if (phase === 'before') {
        // Решение и запись фиксируются вместе. Повтор читает квитанцию applyPlan.
        const [accepted] = await tx.update(photoPlans).set({ status: 'accepted' }).where(and(pending, sql`not exists(
          select 1 from app.change_groups g join app.change_groups u on u.undo_of = g.id
          where g.message_id = ${plan.messageId}
        )`)).returning({ id: photoPlans.id })
        if (!accepted) throw new EngineError('CONFLICT', 'Карточка больше не действует.')
      }
      else {
        const actual = await describe(tx, changes, timeZone)
        if (actual.fingerprint !== plan.fingerprint || !isDeepStrictEqual(actual.details, plan.details)) {
          throw new EngineError('CONFLICT', 'Данные на карточке изменились.')
        }
      }
    })
    return { status: 'accepted' as const }
  }
  catch (error) {
    if (!(error instanceof EngineError) || error.code === 'DATABASE' || error.code === 'BUSY') throw error
    return finish('stale')
  }
}
