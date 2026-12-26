import { and, desc, eq, isNull, ne, or, sql, type SQLWrapper } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { ChatScope } from '../../shared/chat'
import { rememberRuleSchema, ruleTitleSchema, type RuleSuggestion } from '../../shared/rules'
import { db, withTransaction } from '../db'
import { chats, messages, rules, ruleSuggestions, sections } from '../db/schema'
import { acceptRuleSuggestion, EngineError } from '../engine'
import { getSection } from '../engine/catalog'
import { parse } from '../engine/errors'
import { chatAccess } from '../engine/scope'

export const suggestRuleSchema = rememberRuleSchema.extend({ title: ruleTitleSchema, enabled: z.boolean().optional() })
const decisionSchema = z.strictObject({ messageId: z.uuid().toLowerCase(), decision: z.enum(['accept', 'decline']) })
export type OfferRule = (rule: RuleSuggestion) => boolean

// Подсказка хранится отдельно от действующих правил. Решение относится только к
// предложению в конкретном ответе, браузер не передаёт ни текст, ни область.
function normalized(value: SQLWrapper | string) {
  return sql`trim(regexp_replace(replace(lower(normalize(${value}, NFKC)), 'ё', 'е'), '[^[:alnum:]]+', ' ', 'g'))`
}

export async function offerRule(input: z.infer<typeof suggestRuleSchema>, context: {
  pool: Pool, scope: ChatScope, offer?: OfferRule,
}) {
  const sectionId = input.sectionId === undefined ? context.scope.sectionId : input.sectionId
  return withTransaction(context.pool, async (tx) => {
    const access = await chatAccess(tx, context.scope)
    // Из чата раздела запись в общей памяти требует подтверждения пользователя.
    if (sectionId !== null) {
      access!.rule(sectionId)
      await getSection(tx, sectionId)
    }
    if (!context.offer) throw new EngineError('CONFLICT', 'Предложение можно добавить только к ответу в чате.')
    const duplicate = (table: typeof rules | typeof ruleSuggestions) => and(
      sectionId ? eq(table.sectionId, sectionId) : isNull(table.sectionId),
      or(sql`${normalized(table.title)} = ${normalized(input.title)}`,
        // Предложение короткое. Большие тексты записей по запросу не выгружаем и не нормализуем.
        sql`case when char_length(${table.text}) <= 1000 then ${normalized(table.text)} = ${normalized(input.text)} else false end`),
    )
    const [existing] = await tx.select({ id: rules.id }).from(rules)
      .where(and(eq(rules.archived, false), duplicate(rules))).limit(1)
    if (existing) return { offered: false }
    const [previous] = await tx.select({ id: ruleSuggestions.messageId }).from(ruleSuggestions)
      .where(and(ne(ruleSuggestions.status, 'accepted'), duplicate(ruleSuggestions))).limit(1)
    if (previous) return { offered: false }
    return { offered: context.offer({ ...input, enabled: input.enabled ?? true, sectionId, status: 'pending' }) }
  }, 'read')
}

export async function declinedRules(pool: Pool, scope: ChatScope) {
  const rows = await db(pool).select({
    title: ruleSuggestions.title, text: ruleSuggestions.text, sectionId: ruleSuggestions.sectionId,
  }).from(ruleSuggestions).innerJoin(messages, eq(messages.id, ruleSuggestions.messageId))
    .innerJoin(chats, eq(chats.id, messages.chatId))
    .leftJoin(sections, eq(ruleSuggestions.sectionId, sections.id))
    .where(and(eq(ruleSuggestions.status, 'declined'), eq(ruleSuggestions.enabled, true), scope.sectionId
      ? eq(chats.sectionId, scope.sectionId)
      : or(isNull(ruleSuggestions.sectionId), eq(sections.archived, false))))
    .orderBy(desc(messages.position)).limit(16)
  if (!rows.length) return
  return Buffer.byteLength(JSON.stringify(rows)) <= 4000 ? rows : rows.map(({ title, sectionId }) => ({ title, sectionId }))
}

export async function decideRuleSuggestion(pool: Pool, input: unknown) {
  const { messageId, decision } = parse(decisionSchema, input)
  const database = db(pool)
  const [message] = await database.select({
    chatId: messages.chatId, sectionId: chats.sectionId, replyTo: messages.replyTo,
  }).from(messages).innerJoin(chats, eq(messages.chatId, chats.id))
    .innerJoin(ruleSuggestions, eq(ruleSuggestions.messageId, messages.id))
    .where(and(eq(messages.id, messageId), eq(messages.role, 'assistant'), eq(messages.status, 'done'), eq(chats.archived, false)))
  if (!message?.replyTo) throw new EngineError('NOT_FOUND', 'Предложение не найдено.')
  if (decision === 'accept') {
    await acceptRuleSuggestion(messageId, {
      // source участвует в проверке повторного запроса.
      pool, messageId: message.replyTo, clientId: messageId, source: 'Заметка по предложению ИИ',
      scope: { chatId: message.chatId, sectionId: message.sectionId },
    })
  }
  else {
    const rows = await database.update(ruleSuggestions).set({ status: 'declined' })
      .where(and(eq(ruleSuggestions.messageId, messageId), ne(ruleSuggestions.status, 'accepted')))
      .returning({ id: ruleSuggestions.messageId })
    if (!rows.length) throw new EngineError('CONFLICT', 'Предложение уже принято.')
  }
  return { ok: true }
}
