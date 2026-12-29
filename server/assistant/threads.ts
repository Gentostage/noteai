import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { ChatItem } from '../../shared/chat'
import { db, type Tx } from '../db'
import { chats, messageFiles, messages, sections } from '../db/schema'
import { EngineError, parse } from '../engine/errors'
import { checkPhotos } from '../files/photos'
import { attachDictation, fileIdsForMessage } from './message-files'
import { replacePhotoPlan } from './photo-plans'
import { retryTarget } from './retry'

const areaSchema = z.strictObject({ sectionId: z.uuid().toLowerCase().optional() })
const patchSchema = z.union([
  z.strictObject({ chatId: z.uuid(), title: z.string().trim().min(1).max(80) }),
  z.strictObject({ chatId: z.uuid(), archived: z.literal(true) }),
])

export const sendMessageSchema = z.strictObject({
  clientId: z.string().trim().min(1).max(200),
  text: z.string().trim().max(16000).default(''),
  fileIds: z.array(z.uuid().toLowerCase()).max(5, 'К одному сообщению можно прикрепить до 5 фото.').optional(),
  voiceDraftId: z.uuid().toLowerCase().optional(),
  sectionId: z.uuid().toLowerCase().nullish(),
  chatId: z.uuid().toLowerCase().nullish(),
}).refine(value => value.text || value.fileIds?.length || retryTarget(value.clientId), 'Напишите сообщение или добавьте фото.')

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
export async function insertTurn(tx: Tx, input: z.infer<typeof sendMessageSchema>, store?: Parameters<typeof checkPhotos>[2]) {
  const { text, clientId, chatId, sectionId } = input
  let fileIds = input.fileIds ?? []
  const [prior] = await tx.select({ message: messages, sectionId: chats.sectionId }).from(messages)
    .innerJoin(chats, eq(chats.id, messages.chatId)).where(eq(messages.clientId, clientId))
  if (prior) {
    if ((chatId && chatId !== prior.message.chatId) || (sectionId !== undefined && sectionId !== prior.sectionId)
      || prior.message.text !== text || (!(retryTarget(clientId) && !input.fileIds)
        && (await fileIdsForMessage(tx, prior.message.id)).join() !== fileIds.join())) {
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
    fileIds = await fileIdsForMessage(tx, original.id)
    if (input.fileIds && input.fileIds.join() !== fileIds.join()) {
      throw new EngineError('CONFLICT', 'При повторе нельзя менять фотографии.')
    }
  }
  if (!text && !fileIds.length) throw new EngineError('VALIDATION', 'Напишите сообщение или добавьте фото.')
  if (fileIds.length) await checkPhotos(tx, fileIds, store)
  // Явный null начинает новый чат. Без chatId, как при пересылке с Главной, продолжаем последний чат области.
  let id = chatId
  let areaId = sectionId ?? null
  if (id === undefined) {
    const [last] = await tx.select({ id: chats.id }).from(chats)
      .where(and(area(sectionId), eq(chats.archived, false))).orderBy(...byActivity()).limit(1)
    id = last?.id
  }
  if (id) {
    const [chat] = await tx.select().from(chats).where(eq(chats.id, id)).for('update')
    if (!chat || chat.archived || (sectionId !== undefined && chat.sectionId !== sectionId)) missing()
    await ensureActiveSection(tx, chat.sectionId)
    areaId = chat.sectionId
    await replacePhotoPlan(tx, id)
    await tx.update(chats).set({ updatedAt: sql`clock_timestamp()` }).where(eq(chats.id, id))
  }
  else {
    await ensureActiveSection(tx, sectionId ?? null)
    const title = Array.from(text.replace(/\s+/gu, ' ')).slice(0, 80).join('') || 'Фото'
    const [created] = await tx.insert(chats).values({ sectionId, title }).returning({ id: chats.id })
    id = created!.id
  }
  const [created] = await tx.insert(messages).values({ text, clientId, chatId: id, role: 'user' }).returning()
  if (fileIds.length) {
    await tx.insert(messageFiles).values(fileIds.map((fileId, position) => ({ messageId: created!.id, fileId, position })))
  }
  if (input.voiceDraftId) await attachDictation(tx, input.voiceDraftId, id, areaId, created!.id)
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
const longHistoryTokens = 20_000

type ChatUsage = Pick<ChatItem, 'contextTokens' | 'newTokens' | 'cachedTokens' | 'totalTokens' | 'totalCost'>

async function readChats(pool: Pool, filter: { id?: string, sectionId?: string }, latestOnly = false) {
  const where = filter.id ? eq(chats.id, filter.id) : and(
    area(filter.sectionId), eq(chats.archived, false), sql`(${chats.sectionId} is null or not ${sections.archived})`,
  )
  const query = db(pool).select({
    id: chats.id, title: chats.title, sectionId: chats.sectionId, updatedAt: chats.updatedAt,
    // У последней попытки может не быть статистики. Для контекста берём последний
    // известный вход, для сумм — известные части всех попыток этого чата.
    totals: sql<ChatUsage>`(
      select json_build_object(
        'contextTokens', (array_agg(r.input order by r.started_at desc, r.position desc, r.id desc)
          filter (where r.input is not null))[1],
        'newTokens', json_build_object(
          'tokens', sum(coalesce(r.new_input, 0) + coalesce(r.output, 0))
            filter (where r.new_input is not null or r.output is not null),
          'unknown', count(*) filter (where r.tokens and (r.new_input is null or r.output is null)) > 0
        ),
        'cachedTokens', json_build_object(
          'tokens', sum(r.cached),
          'unknown', count(*) filter (where r.tokens and r.cached is null) > 0
        ),
        'totalCost', json_build_object('cost', sum(r.cost)::text, 'unknown', count(r.cost) < count(*)),
        'totalTokens', json_build_object(
          'tokens', sum(coalesce(r.input, 0)::bigint + coalesce(r.output, 0))
            filter (where r.input is not null or r.output is not null),
          'unknown', count(*) filter (where r.tokens and (r.input is null or r.output is null)) > 0
        )
      )
      from (
        select r.cost, r.input, r.output, true as tokens, r.cached, r.input::bigint - r.cached as new_input,
          r.started_at, m.position, r.id
        from app.messages m left join app.model_requests r on r.message_id = m.id
        where m.chat_id = ${chats.id} and m.role = 'user' and m.status <> 'processing'
        union all
        select cost, null, null, false, null, null, null, null, null
        from app.transcriptions where chat_id = ${chats.id} and outcome <> 'pending'
      ) r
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
