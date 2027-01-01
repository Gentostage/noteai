import { and, count, desc, eq, isNull, ne, or, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import { noteWriteSchema, type NoteItem, type NotePreview } from '../../shared/notes'
import { rememberRuleSchema, ruleTextSchema, type ruleSchema, type RuleItem } from '../../shared/rules'
import { withTransaction, type Tx } from '../db'
import { changeGroups, entries, messages, rules, ruleSuggestions, sections, type Change, type Rule } from '../db/schema'
import type { ToolScope } from './agent-access'
import { checkVersion, getSection } from './catalog'
import { EngineError, parse } from './errors'
import { chatAccess, scopeViolation, type ChatAccess } from './scope'

function inferredTitle(text: string) {
  return text.replace(/\s+/gu, ' ').trim().slice(0, 100).trimEnd() || 'Запись в памяти'
}

const ruleArea = (sectionId: string | null) => sectionId ? eq(rules.sectionId, sectionId) : isNull(rules.sectionId)
const active = sql`not ${rules.archived}`
const profile = isNull(rules.sectionId)
const title = sql<string>`coalesce(nullif(${rules.title}, ''),
  nullif(rtrim(left(btrim(regexp_replace(${rules.text}, '[[:space:]]+', ' ', 'g')), 100)), ''), 'Запись в памяти')`
const noteMeta = {
  id: rules.id, title, sectionId: rules.sectionId, enabled: rules.enabled, version: rules.version, createdBy: rules.createdBy,
}
const visible = (access?: ChatAccess) => and(active, or(profile, eq(sections.archived, false)),
  access?.sectionId ? or(profile, eq(rules.sectionId, access.sectionId)) : undefined)

type ReadContext = { pool: Pool, scope?: ToolScope }

export function listRules({ pool, scope, onlyEnabled }: ReadContext & { onlyEnabled?: boolean }): Promise<RuleItem[]> {
  return withTransaction(pool, async tx => {
    const access = await chatAccess(tx, scope)
    const rows = await tx.select({ ...noteMeta, text: rules.text }).from(rules).leftJoin(sections, eq(rules.sectionId, sections.id))
      .where(and(visible(access), onlyEnabled ? eq(rules.enabled, true) : undefined)).orderBy(rules.position)
    return rows.map(({ id, ...note }) => ({ ruleId: id, ...note }))
  }, 'read')
}

const notesQuerySchema = z.strictObject({
  sectionId: z.uuid().toLowerCase().nullable().optional(),
  query: z.string().trim().max(200).optional(),
  limit: z.int().positive().max(100).default(50),
  offset: z.int().nonnegative().default(0),
})

export async function listNotes({ pool, scope, ...input }: ReadContext & z.input<typeof notesQuerySchema>): Promise<{ items: NotePreview[], total: number }> {
  const { sectionId, query, limit, offset } = parse(notesQuerySchema, input)
  return withTransaction(pool, async tx => {
    const access = await chatAccess(tx, scope)
    if (sectionId) access?.section(sectionId)
    const document = sql`to_tsvector('russian'::regconfig, ${rules.title} || ' ' || ${rules.text})`
    const textQuery = query ? sql`websearch_to_tsquery('russian'::regconfig, ${query})` : undefined
    const where = and(visible(access), sectionId === undefined ? undefined : ruleArea(sectionId),
      textQuery ? sql`${document} @@ ${textQuery}` : undefined)
    const [stats] = await tx.select({ total: count() }).from(rules).leftJoin(sections, eq(rules.sectionId, sections.id)).where(where)
    const items = await tx.select({ ...noteMeta, preview: sql<string>`left(${rules.text}, 160)` })
      .from(rules).leftJoin(sections, eq(rules.sectionId, sections.id)).where(where)
      .orderBy(...(!access && sectionId !== undefined ? [desc(rules.enabled)] : []),
        ...(textQuery ? [desc(sql`ts_rank(${document}, ${textQuery})`)] : []), desc(rules.position), rules.id)
      .limit(limit).offset(offset)
    return { items, total: stats!.total }
  }, 'read')
}

export async function readNote({ pool, scope, id }: ReadContext & { id: string }): Promise<NoteItem> {
  const noteId = parse(z.uuid().toLowerCase(), id)
  return withTransaction(pool, async tx => {
    const access = await chatAccess(tx, scope)
    const [note] = await tx.select({ ...noteMeta, text: rules.text }).from(rules).leftJoin(sections, eq(rules.sectionId, sections.id))
      .where(and(visible(access), eq(rules.id, noteId)))
    if (!note) {
      if (access) scopeViolation()
      throw new EngineError('NOT_FOUND', 'Запись в памяти не найдена.')
    }
    return note
  }, 'read')
}

async function checkRuleLimit(tx: Tx, sectionId: string | null) {
  const [total] = await tx.select({ count: count() }).from(rules)
    .where(and(ruleArea(sectionId), active, eq(rules.enabled, true)))
  if (total!.count >= 64) throw new EngineError('CONFLICT', 'В одной области может быть не более 64 учитываемых записей в памяти.')
}

async function checkNoteTitle(tx: Tx, sectionId: string | null, name: string, exceptId?: string) {
  const [duplicate] = await tx.select({ id: rules.id }).from(rules)
    .where(and(ruleArea(sectionId), active, exceptId ? ne(rules.id, exceptId) : undefined,
      sql`lower(regexp_replace(${title}, '[[:space:]]+', '', 'g')) = lower(regexp_replace(${name}, '[[:space:]]+', '', 'g'))`)).limit(1)
  if (duplicate) throw new EngineError('CONFLICT', 'Запись в памяти с таким названием уже существует.')
}

async function checkRuleText(tx: Tx, sectionId: string | null, text: string, exceptId?: string) {
  parse(ruleTextSchema, text, 'text')
  const [duplicate] = await tx.select({ id: rules.id }).from(rules)
    .where(and(ruleArea(sectionId), active, eq(rules.enabled, true), exceptId ? ne(rules.id, exceptId) : undefined,
      sql`lower(${rules.text}) = lower(${text})`)).limit(1)
  if (duplicate) throw new EngineError('CONFLICT', 'Запись в памяти с таким текстом уже учитывается.')
}

type NewNote = Pick<Rule, 'title' | 'text' | 'sectionId' | 'enabled'>

async function insertNote(tx: Tx, input: NewNote, createdBy: NoteItem['createdBy']): Promise<Change> {
  if (input.sectionId) await getSection(tx, input.sectionId)
  if (input.enabled) {
    await checkRuleText(tx, input.sectionId, input.text)
    await checkRuleLimit(tx, input.sectionId)
  }
  await checkNoteTitle(tx, input.sectionId, input.title)
  const [after] = await tx.insert(rules).values({ ...input, createdBy }).returning()
  return { kind: 'rule', parentId: null, before: null, after: after! }
}

export async function createRule(tx: Tx, input: z.infer<typeof rememberRuleSchema>, access?: ChatAccess): Promise<Change> {
  const sectionId = input.sectionId === undefined ? access?.sectionId ?? null : input.sectionId
  access?.rule(sectionId)
  return insertNote(tx, { sectionId, text: input.text, title: input.title ?? inferredTitle(input.text), enabled: true }, access ? 'ai' : 'user')
}

async function writableRule(tx: Tx, id: string, expectedVersion?: number, access?: ChatAccess) {
  const [before] = await tx.select().from(rules).where(and(eq(rules.id, id), access ? ruleArea(access.sectionId) : undefined))
  if (!before) {
    if (access) scopeViolation()
    throw new EngineError('NOT_FOUND', 'Запись в памяти не найдена.')
  }
  if (before.sectionId) await getSection(tx, before.sectionId)
  if (before.archived && !before.enabled) {
    const [moved] = await tx.select({ id: entries.id }).from(entries).where(eq(entries.id, before.id))
    if (moved) throw new EngineError('CONFLICT', 'Запись перенесена из памяти. Прежнюю правку памяти отменить нельзя.')
  }
  checkVersion(before, expectedVersion)
  return before
}

type NotePatch = Partial<Pick<Rule, 'title' | 'text' | 'enabled' | 'archived'>>

async function updateNote(tx: Tx, before: Rule, patch: NotePatch): Promise<Change> {
  const [after] = await tx.update(rules).set({ ...patch, version: before.version + 1 }).where(eq(rules.id, before.id)).returning()
  return { kind: 'rule', parentId: null, before, after: after! }
}

async function editNote(tx: Tx, before: Rule, input: NotePatch) {
  if (before.archived) throw new EngineError('CONFLICT', 'Запись в памяти уже удалена.')
  const title = input.title ?? (before.title || inferredTitle(input.text ?? before.text))
  const text = input.text ?? before.text
  const enabled = input.enabled ?? before.enabled
  if (title !== before.title) await checkNoteTitle(tx, before.sectionId, title, before.id)
  if (enabled && (!before.enabled || text !== before.text)) await checkRuleText(tx, before.sectionId, text, before.id)
  if (enabled && !before.enabled) await checkRuleLimit(tx, before.sectionId)
  return updateNote(tx, before, { title, text, enabled })
}

function archiveNote(tx: Tx, before: Rule) {
  if (before.archived) throw new EngineError('CONFLICT', 'Запись в памяти уже удалена.')
  return updateNote(tx, before, { archived: true })
}

export async function writeNote(tx: Tx, input: z.infer<typeof noteWriteSchema>, access?: ChatAccess, append = false): Promise<Change> {
  if (!('id' in input)) {
    access?.rule(input.sectionId)
    return insertNote(tx, input, access ? 'ai' : 'user')
  }
  const before = await writableRule(tx, input.id, input.expectedVersion, access)
  if ('remove' in input) return archiveNote(tx, before)
  // Дополняем только после проверки clientId. Повтор возможен и после удаления записи.
  if (append && input.text) {
    const join = before.text && !before.text.endsWith('\n') && !input.text.startsWith('\n') ? '\n' : ''
    input = { ...input, text: before.text + join + input.text }
    parse(noteWriteSchema, input)
  }
  return editNote(tx, before, input)
}

export async function writeRule(tx: Tx, input: z.infer<typeof ruleSchema>, access?: ChatAccess): Promise<Change> {
  if (!('ruleId' in input)) return createRule(tx, input, access)
  const before = await writableRule(tx, input.ruleId, input.expectedVersion, access)
  return 'title' in input || 'text' in input || 'enabled' in input ? editNote(tx, before, input) : archiveNote(tx, before)
}

export async function restoreRule(tx: Tx, change: Change, expectedVersion?: number, access?: ChatAccess): Promise<Change> {
  const { before, after } = change
  if (!('text' in after) || (before && !('text' in before))) {
    throw new EngineError('DATABASE', 'Повреждён журнал изменений записи в памяти.')
  }
  const current = await writableRule(tx, after.id, expectedVersion, access)
  if (!before) return updateNote(tx, current, { archived: true })
  // В старых снимках правила нет названия и признака включения. Сохраняем текущие значения этих полей.
  const { title = current.title, text, enabled = current.enabled, archived } = before
  if (!archived) {
    const activates = current.archived || !current.enabled
    if (enabled && (activates || current.text !== text)) await checkRuleText(tx, current.sectionId, text, current.id)
    if (enabled && activates) await checkRuleLimit(tx, current.sectionId)
    if (current.archived || title !== current.title || (!title && text !== current.text)) {
      await checkNoteTitle(tx, current.sectionId, title || inferredTitle(text), current.id)
    }
  }
  return updateNote(tx, current, { title, text, enabled, archived })
}

export async function writeAcceptedRule(tx: Tx, suggestionId: string, requestId: string, access: ChatAccess): Promise<Change> {
  const original = await access.message(requestId)
  const [proposal] = await tx.select({
    title: ruleSuggestions.title, text: ruleSuggestions.text, sectionId: ruleSuggestions.sectionId, enabled: ruleSuggestions.enabled,
  }).from(ruleSuggestions).innerJoin(messages, eq(messages.id, ruleSuggestions.messageId))
    .where(and(eq(ruleSuggestions.messageId, suggestionId), eq(ruleSuggestions.status, 'pending'),
      eq(messages.chatId, access.chatId), eq(messages.role, 'assistant'), eq(messages.replyTo, requestId), eq(messages.status, 'done')))
    .for('update')
  if (!proposal || original.replyTo !== null || original.status !== 'done') {
    throw new EngineError('CONFLICT', 'Предложение уже обработано или недоступно.')
  }
  if (proposal.sectionId !== null) access.rule(proposal.sectionId)
  const { rows } = await tx.execute(sql`
    select 1 from ${changeGroups} g join ${changeGroups} u on u.undo_of = g.id where g.message_id = ${requestId} limit 1
  `)
  if (rows.length) throw new EngineError('CONFLICT', 'Исходное сообщение уже отменено.')
  const { enabled, ...data } = proposal
  parse(rememberRuleSchema, data)
  const change = await insertNote(tx, { ...data, enabled }, 'ai')
  await tx.update(ruleSuggestions).set({ status: 'accepted' }).where(eq(ruleSuggestions.messageId, suggestionId))
  return change
}
