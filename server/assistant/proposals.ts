import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { ChatScope, ChatTransition } from '../../shared/chat'
import { db, type Tx } from '../db'
import { chats, messageFiles, messages, proposalDeliveries, sections } from '../db/schema'
import { fileIdsForMessage } from './message-files'
import { EngineError } from '../engine/errors'
import { scopeViolation } from '../engine/scope'
import { filesFor } from '../files/storage'
import { insertTurn } from './threads'

export const confirmSchema = z.strictObject({ proposalId: z.uuid().toLowerCase() })

type ConfirmationTurn = { scope: ChatScope, messageId: string }
export type Forwarded = { chatId: string, messageId: string }
type Destination = ChatTransition & { sectionId: string }

export function isDestination(item: ChatTransition): item is Destination {
  return item.sectionId !== null && !!item.draft.trim()
}

// Чат раздела может вернуть только исходную фразу на Главную. Для Главной
// проверяем список после инструментов: раздел мог появиться в этом же ходе.
export async function checkedTransitions(pool: Pool, scope: ChatScope, text: string, items: ChatTransition[] = []) {
  if (!items.length) return []
  if (scope.sectionId) return items.some(item => item.sectionId === null) ? [{ sectionId: null, draft: text }] : []
  const drafts = new Map<string, Set<string>>()
  for (const { sectionId, draft } of items) {
    if (!sectionId || !z.uuid().safeParse(sectionId).success) continue
    const id = sectionId.toLowerCase()
    const parts = drafts.get(id) ?? new Set<string>()
    if (draft.trim()) parts.add(draft.trim())
    drafts.set(id, parts)
  }
  if (!drafts.size) return []
  const rows = await db(pool).select({ id: sections.id }).from(sections)
    .where(and(inArray(sections.id, [...drafts.keys()]), eq(sections.archived, false), isNull(sections.builtin)))
  const active = new Set(rows.map(s => s.id))
  const result: ChatTransition[] = []
  for (const [sectionId, parts] of drafts) {
    if (active.has(sectionId)) result.push({ sectionId, draft: [...parts].join('\n') })
  }
  return result
}

// Проверка по порядку сообщений, а не времени завершения: в очереди могут
// находиться ещё несколько реплик пользователя из этого же чата.
async function previousProposal(tx: Tx, { scope, messageId }: ConfirmationTurn) {
  if (scope.sectionId !== null) scopeViolation()
  const [current] = await tx.select({ position: messages.position, text: messages.text }).from(messages)
    .innerJoin(chats, eq(chats.id, messages.chatId))
    .where(and(eq(messages.id, messageId), eq(messages.chatId, scope.chatId), eq(messages.role, 'user'),
      eq(messages.status, 'processing'), eq(chats.archived, false)))
  if (!current || !isConsent(current.text) || (await fileIdsForMessage(tx, messageId)).length) return
  const [previous] = await tx.select({ id: messages.id, role: messages.role, status: messages.status, transitions: messages.transitions })
    .from(messages).where(and(eq(messages.chatId, scope.chatId), lt(messages.position, current.position)))
    .orderBy(desc(messages.position)).limit(1)
  if (previous?.role === 'assistant' && previous.status === 'done' && previous.transitions.some(isDestination)) return previous.id
}

const consentPhrases = new Set([
  'да', 'да отправь', 'да отправьте', 'отправь', 'отправьте', 'отправить', 'подтверждаю',
  'ага', 'угу', 'ок', 'окей', 'давай', 'верно', 'да все верно', 'записывай',
])

function isConsent(text: string) {
  const phrase = text.trim().toLowerCase().replaceAll('ё', 'е').replace(/[.!…]+$/u, '').trimEnd()
  return consentPhrases.has(phrase.replace(/[,\s]+/gu, ' '))
}

// Сравниваем сами части, включая раздел и дословный текст, во всём чате.
// Так повтор скрывает старую кнопку и в истории, созданной до обновления.
export async function replacedParts(database: Pick<Tx, 'execute'>, proposalIds: string[]) {
  const { rows } = await database.execute<{ proposal_id: string, section_id: string }>(sql`
    select earlier.id as proposal_id, part ->> 'sectionId' as section_id
    from ${messages} earlier cross join lateral jsonb_array_elements(earlier.transitions) part
    where earlier.id = any(${sql.param(proposalIds)}::uuid[])
      and part ->> 'sectionId' is not null and part ->> 'draft' <> ''
      and exists (
        select 1 from ${messages} later
        where later.chat_id = earlier.chat_id and later.position > earlier.position
          and later.role = 'assistant' and later.status = 'done'
          and later.transitions @> jsonb_build_array(part)
          and array(select file_id from ${messageFiles} where message_id in (earlier.reply_to, earlier.id) order by position)
            = array(select file_id from ${messageFiles} where message_id in (later.reply_to, later.id) order by position)
      )
  `)
  return new Set(rows.map(row => row.proposal_id + '/' + row.section_id))
}

export async function confirmationId(pool: Pool, scope: ChatScope, message: { id: string, text: string }) {
  if (scope.sectionId !== null || !isConsent(message.text)) return
  return db(pool).transaction(async (tx) => {
    const id = await previousProposal(tx, { scope, messageId: message.id })
    if (!id) return
    const [already] = await tx.select({ id: proposalDeliveries.proposalId }).from(proposalDeliveries)
      .where(eq(proposalDeliveries.proposalId, id)).limit(1)
    if (!already) return id
  })
}

export async function dispatchProposal(pool: Pool, proposalId: string, turn?: ConfirmationTurn) {
  return db(pool).transaction(async (tx) => {
    if (turn && await previousProposal(tx, turn) !== proposalId) {
      throw new EngineError('CONFLICT', 'Подтвердить можно только последнее предложение в предыдущем ответе этого чата.')
    }
    const [proposal] = await tx.select({
      chatId: messages.chatId, sectionId: chats.sectionId, transitions: messages.transitions, replyTo: messages.replyTo,
    }).from(messages).innerJoin(chats, eq(messages.chatId, chats.id))
      .where(and(eq(messages.id, proposalId), eq(messages.role, 'assistant'), eq(messages.status, 'done'),
        eq(chats.archived, false))).for('update')
    if (!proposal || proposal.sectionId !== null || !proposal.transitions.some(isDestination)) {
      throw new EngineError('NOT_FOUND', 'Предложение не найдено или чат перенесён в архив.')
    }
    const existing = await tx.select().from(proposalDeliveries).where(eq(proposalDeliveries.proposalId, proposalId))
    const replaced = await replacedParts(tx, [proposalId])
    const forwarded: Forwarded[] = []
    const deliveries = [...existing]
    const direct = await fileIdsForMessage(tx, proposal.replyTo!)
    const fileIds = direct.length ? direct : await fileIdsForMessage(tx, proposalId)
    // Пары сообщений и отметки отправки фиксируются вместе. После перезапуска
    // не начатые дочерние ходы подберёт обычная очередь.
    for (const part of proposal.transitions.filter(isDestination)) {
      const { sectionId, draft } = part
      if (existing.some(row => row.sectionId === sectionId) || replaced.has(proposalId + '/' + sectionId)) continue
      let messageId: string | null = null
      let error: string | null = null
      try {
        const { message } = await tx.transaction(inner => insertTurn(inner, { text: draft, fileIds, sectionId, clientId: randomUUID() }, filesFor(pool)))
        messageId = message.id
        forwarded.push({ chatId: message.chatId, messageId })
      }
      catch (cause) {
        error = cause instanceof EngineError ? cause.message : 'Не удалось отправить сообщение в раздел.'
      }
      const delivery = { proposalId, sectionId, messageId, error }
      await tx.insert(proposalDeliveries).values(delivery)
      deliveries.push(delivery)
    }
    if (!deliveries.length) throw new EngineError('CONFLICT', 'Предложение заменено. Подтвердите новое предложение.')
    const sent = deliveries.filter(row => row.messageId).length
    return { chatId: proposal.chatId, forwarded, sent, failed: deliveries.length - sent }
  })
}
