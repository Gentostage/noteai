import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { ChatItem } from '../../shared/chat'
import { db, type Tx } from '../db'
import { chats, messages, sections } from '../db/schema'
import { EngineError, parse } from '../engine/errors'
import { retryTarget } from './retry'

const areaSchema = z.strictObject({ sectionId: z.uuid().toLowerCase().optional() })
const patchSchema = z.union([
  z.strictObject({ chatId: z.uuid(), title: z.string().trim().min(1).max(80) }),
  z.strictObject({ chatId: z.uuid(), archived: z.literal(true) }),
])

export const sendMessageSchema = z.strictObject({
  clientId: z.string().trim().min(1).max(200),
  text: z.string().trim().min(1).max(16000),
  sectionId: z.uuid().toLowerCase().nullish(),
  chatId: z.uuid().toLowerCase().nullish(),
})

function area(sectionId?: string | null) {
  return sectionId ? eq(chats.sectionId, sectionId) : isNull(chats.sectionId)
}

function byActivity() {
  return [desc(chats.updatedAt), desc(chats.id)]
}

function missing(): never {
  throw new EngineError('NOT_FOUND', 'Чат не найден или перенесён в архив.')
}

async function ensureActiveSection(tx: Tx, sectionId: string | null) {
  if (!sectionId) return
  const [section] = await tx.select({ archived: sections.archived }).from(sections)
    .where(eq(sections.id, sectionId)).for('share')
  if (!section || section.archived) throw new EngineError('NOT_FOUND', 'Раздел не найден или перенесён в архив.')
}

// Вся пара сообщений и, при необходимости, её новый чат появляются одной транзакцией.
export async function insertTurn(tx: Tx, input: z.infer<typeof sendMessageSchema>) {
  const { text, clientId, chatId, sectionId } = input
  const [prior] = await tx.select({ message: messages, sectionId: chats.sectionId }).from(messages)
    .innerJoin(chats, eq(chats.id, messages.chatId)).where(eq(messages.clientId, clientId))
  if (prior) {
    if ((chatId && chatId !== prior.message.chatId) || (sectionId !== undefined && sectionId !== prior.sectionId)
      || prior.message.text !== text) {
      throw new EngineError('CONFLICT', 'Этот идентификатор отправки уже использован для другого сообщения.')
    }
    return { message: prior.message, inserted: false }
  }
  if (clientId.startsWith('retry:')) {
    const target = retryTarget(clientId)
    const [original] = target && chatId ? await tx.select({ id: messages.id }).from(messages)
      .where(and(eq(messages.id, target), eq(messages.chatId, chatId), eq(messages.role, 'user'),
        eq(messages.status, 'error'), eq(messages.text, text))) : []
    if (!original) throw new EngineError('CONFLICT', 'Повторить можно только неудавшееся сообщение этого чата без изменения текста.')
  }
  // Явный null начинает новый чат. Старый клиент без chatId продолжает последнюю переписку.
  let id = chatId
  if (id === undefined) {
    const [last] = await tx.select({ id: chats.id }).from(chats)
      .where(and(area(sectionId), eq(chats.archived, false))).orderBy(...byActivity()).limit(1)
    id = last?.id
  }
  if (id) {
    const [chat] = await tx.select().from(chats).where(eq(chats.id, id)).for('update')
    if (!chat || chat.archived || (sectionId !== undefined && chat.sectionId !== sectionId)) missing()
    await ensureActiveSection(tx, chat.sectionId)
    await tx.update(chats).set({ updatedAt: sql`clock_timestamp()` }).where(eq(chats.id, id))
  }
  else {
    await ensureActiveSection(tx, sectionId ?? null)
    const title = Array.from(text.replace(/\s+/gu, ' ')).slice(0, 80).join('')
    const [created] = await tx.insert(chats).values({ sectionId, title }).returning({ id: chats.id })
    id = created!.id
  }
  const [created] = await tx.insert(messages).values({ text, clientId, chatId: id, role: 'user' }).returning()
  await tx.insert(messages).values({ role: 'assistant', replyTo: created!.id, chatId: id, text: '' })
  return { message: created!, inserted: true }
}

export async function updateChat(pool: Pool, input: unknown) {
  const { chatId, ...patch } = parse(patchSchema, input)
  await db(pool).transaction(async (tx) => {
    const [chat] = await tx.select().from(chats).where(eq(chats.id, chatId)).for('update')
    if (!chat || chat.archived) missing()
    await ensureActiveSection(tx, chat.sectionId)
    if ('archived' in patch) {
      const [inProgress] = await tx.select({ id: messages.id }).from(messages)
        .where(and(eq(messages.chatId, chatId), eq(messages.status, 'processing'))).limit(1)
      if (inProgress) throw new EngineError('CONFLICT', 'Дождитесь ответа перед переносом чата в архив.')
    }
    await tx.update(chats).set(patch).where(eq(chats.id, chatId))
  })
  return { ok: true }
}

// Считаем только историю, которая исчезнет в новом чате. Каталог и инструменты останутся.
export const longHistoryTokens = 20_000

async function readChats(pool: Pool, filter: { id?: string, sectionId?: string }, latestOnly = false) {
  const where = filter.id ? eq(chats.id, filter.id) : and(
    area(filter.sectionId), eq(chats.archived, false), sql`(${chats.sectionId} is null or not ${sections.archived})`,
  )
  const query = db(pool).select({
    id: chats.id, title: chats.title, sectionId: chats.sectionId, updatedAt: chats.updatedAt,
    totals: sql<Pick<ChatItem, 'totalCost' | 'totalTokens'>>`(
      select json_build_object(
        'totalCost', json_build_object('cost', sum(r.cost)::text, 'unknown', count(r.cost) < count(*)),
        'totalTokens', json_build_object(
          'tokens', sum(coalesce(r.input, 0)::bigint + coalesce(r.output, 0))
            filter (where r.input is not null or r.output is not null),
          'unknown', count(r.input) < count(*) or count(r.output) < count(*)
        )
      )
      from app.messages m left join app.model_requests r on r.message_id = m.id
      where m.chat_id = ${chats.id} and m.role = 'user' and m.status <> 'processing'
    )`,
    longChat: sql<boolean>`(
      select coalesce(sum(char_length(m.text) / 3 + 6), 0) >= ${longHistoryTokens}
        or coalesce(bool_or(m.needs_new_chat), false)
      from app.messages m where m.chat_id = ${chats.id} and m.status <> 'processing'
    )`,
  }).from(chats).leftJoin(sections, eq(sections.id, chats.sectionId))
    .where(where).orderBy(...byActivity())
  const rows = await (latestOnly ? query.limit(1) : query)
  return rows.map(({ totals, ...row }): ChatItem => ({ ...row, ...totals, updatedAt: row.updatedAt.toISOString() }))
}

export async function listChats(pool: Pool, input: unknown) {
  return { items: await readChats(pool, parse(areaSchema, input)) }
}

export async function readChat(pool: Pool, id?: string) {
  const [chat] = await readChats(pool, { id }, true)
  if (id && !chat) missing()
  return chat ?? null
}
