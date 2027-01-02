import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { ChangeDetail, ChatTransition, JournalPage, MessageItem, MessagePage, ProposalPart, StepSummary, TurnOutcome } from '../../shared/chat'
import type { GoalView } from '../../shared/goals'
import type { EntryDetail, EntryPage } from '../../shared/planner'
import { db } from '../db'
import { changeGroups, chats, collections, fields, journal, messages, photoPlans, proposalDeliveries, relations, ruleSuggestions, sections, type ChatStep } from '../db/schema'
import { parse } from '../engine/errors'
import { isHomeWidgetChange } from '../engine/scope'
import { isOverviewMaterialization } from '../engine/widgets'
import { describeEntry } from './change-details'
import { changeHistory, type Entry } from './change-history'
import { boardEntryKind, changeLabel } from './change-summary'
import { isDestination, replacedParts } from './proposals'
import { localDay, spending, usageByMessage } from './spending'
import type { PeriodSummary } from '../engine/period-summary'
import { periodReport } from './period-report'
import { readChat } from './threads'
import { photosForMessages } from './message-files'
import { targetsForHistory } from './chat-targets'

const page = z.strictObject({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
})
const labels: Record<string, string> = {
  readHelp: 'Проверил справку',
  viewPhotos: 'Рассмотрел фото',
  describeWidgets: 'Проверил обзор', changeWidgets: 'Настроил обзор',
  describeCatalog: 'Проверил структуру разделов', runQuery: 'Проверил данные', calculate: 'Выполнил расчёт',
  readRecipe: 'Проверил команды', upcoming: 'Проверил ближайшие сроки', periodSummary: 'Подвёл итоги периода',
  applyPlan: 'Сохранил изменения', undo: 'Отменил изменения', saveChart: 'Сохранил график',
  removeChart: 'Убрал график', listCharts: 'Проверил графики', suggestRule: 'Проверил предложение',
  searchNotes: 'Проверил память', readNote: 'Прочитал запись в памяти', saveNote: 'Сохранил запись в памяти',
  findEntries: 'Проверил записи', readEntry: 'Прочитал запись', changeEntries: 'Изменил записи',
}
const failedLabels = new Map([
  ['readHelp', 'Не удалось прочитать справку'],
  ['periodSummary', 'Не удалось подвести итоги'],
  ['searchNotes', 'Не удалось проверить память'], ['readNote', 'Не удалось прочитать запись в памяти'],
  ['saveNote', 'Не удалось изменить запись в памяти'], ['suggestRule', 'Не удалось предложить запись в памяти'],
  ['findEntries', 'Не удалось проверить записи'], ['readEntry', 'Не удалось прочитать запись'],
  ['changeEntries', 'Не удалось изменить записи'],
])

function failedStepLabel(result: unknown) {
  if (result && typeof result === 'object' && 'error' in result) {
    const { error } = result
    if (error && typeof error === 'object' && 'details' in error && error.details && typeof error.details === 'object') {
      const { details } = error
      const command = 'op' in details ? details.op : 'command' in details ? details.command : undefined
      if (command === 'trackValue') return 'Не удалось настроить расчёт от отметки'
      if (command === 'markValue') return 'Не удалось обновить отметку'
      if (command === 'asTransfer') return 'Не удалось настроить перемещение'
      if (command === 'setEvent') return 'Не удалось настроить события'
      if (command === 'setFormula') return 'Не удалось изменить расчёт'
      if (command === 'createGoal') return 'Не удалось создать цель'
      if (command === 'setGoalTarget') return 'Не удалось изменить число цели'
      if (command === 'removeGoal') return 'Не удалось убрать цель'
      if (command === 'setRollupScope') return 'Не удалось изменить условия свода'
      if (command === 'allocate') return 'Не удалось распределить величину'
      if (command === 'fulfill') return 'Не удалось подтвердить исполнение'
      if (command === 'setSectionHome') return 'Не удалось изменить видимость раздела на Главной'
      if (command === 'moveSection') return 'Не удалось переставить раздел'
      if (command === 'rememberRule') return 'Не удалось добавить запись в памяти'
    }
  }
  return 'Не удалось выполнить шаг'
}

type Summary = {
  changes: string[]
  undo: MessageItem['undo']
  onlyNewRules: boolean
  entries: (Entry & { groupId: string })[]
  goals: Map<string, GoalView>
  details: ChangeDetail[]
}

export function changesByMessage(pool: Pool, ids: string[], timeZone: string, groupId?: string) {
  return changeSummaries(pool, ids, timeZone, { groupId })
}

export async function agentChangeDetails(pool: Pool, groupId: string, timeZone: string) {
  const summaries = await changeSummaries(pool, [groupId], timeZone, { groupId, agentGroupIds: [groupId] })
  return summaries.get(groupId)?.details ?? []
}

async function changeSummaries(pool: Pool, ids: string[], timeZone: string, { groupId, agentGroupIds = [] }: {
  groupId?: string, agentGroupIds?: string[],
} = {}) {
  const result = new Map<string, Summary>()
  if (!ids.length) return result
  const entries = await db(pool).select({
    groupId: journal.groupId, kind: journal.kind, before: journal.before, after: journal.after,
    parentId: journal.parentId, groupPosition: changeGroups.position, position: journal.position,
    messageId: sql<string>`coalesce(${changeGroups.messageId}, ${changeGroups.id})`, undoOf: changeGroups.undoOf,
    agentKeyId: changeGroups.agentKeyId,
    undone: sql<boolean>`exists(select 1 from app.change_groups u where u.undo_of = ${changeGroups.id})`,
  }).from(changeGroups).innerJoin(journal, eq(journal.groupId, changeGroups.id))
    .where(and(or(
      and(isNull(changeGroups.agentKeyId), or(inArray(changeGroups.messageId, ids),
        and(isNull(changeGroups.messageId), inArray(changeGroups.id, ids)))),
      agentGroupIds.length ? and(isNotNull(changeGroups.agentKeyId), inArray(changeGroups.id, agentGroupIds)) : undefined,
    ), groupId ? eq(changeGroups.id, groupId) : undefined))
    .orderBy(changeGroups.position, journal.position)
  const rows = entries.filter(row => !('setupStep' in row.after) && !isOverviewMaterialization(row))
  const history = await changeHistory(pool, rows)
  for (const row of rows) {
    const { messageId, kind, undoOf, undone } = row
    const created = !row.before
    if (!messageId) continue
    const summary: Summary = result.get(messageId) ?? {
      changes: [], undo: 'available', onlyNewRules: true, entries: [], goals: new Map(), details: [],
    }
    summary.onlyNewRules &&= kind === 'rule' && created && !undoOf
    if (undoOf) summary.undo = null
    else if (undone) summary.undo = 'undone'
    const atStep = history(row)
    const details = describeEntry(row, atStep, timeZone)
    if (details.length || row.agentKeyId) summary.entries.push(row)
    summary.details.push(...details)
    // Короткое описание используется также во время обработки и в истории ошибок.
    if (kind !== 'entry') {
      const first = details[0]
      const table = atStep.name(row.parentId)
      const description = kind === 'record' && created && first
        ? `Добавил запись «${first.label}»${table ? ' в «' + table + '»' : ''}`
        : first ? [first.label, first.value].filter(Boolean).join(' ') : 'Данные не изменились'
      summary.changes.push(description.replaceAll(/\s+/g, ' ').slice(0, 300))
    }
    result.set(messageId, summary)
  }
  // Итог плана иногда лежит на технической строке без описания для ленты.
  for (const { messageId, after, undone } of entries) {
    if (undone || !after.goalResults) continue
    const summary = result.get(messageId)
    for (const goal of after.goalResults) summary?.goals.set(goal.id, goal)
  }
  // Короткое описание может попасть в сохранённый ответ. Текст записей читается из снимков.
  for (const summary of result.values()) {
    const entryChanges = summary.entries.filter(row => row.kind === 'entry')
    if (entryChanges.length) summary.changes.push(changeLabel(entryChanges))
  }
  return result
}

export async function summarizeStep(pool: Pool, messageId: string, step: ChatStep, timeZone: string): Promise<StepSummary> {
  const { name, ok, result } = step
  if (ok && result && typeof result === 'object' && 'needsConfirmation' in result) return { ok, label: 'Подготовил карточку' }
  if (!ok) return { ok, label: name === 'applyPlan' ? failedStepLabel(result) : failedLabels.get(name) ?? 'Не удалось выполнить шаг' }
  if (result && typeof result === 'object' && ('alreadyApplied' in result || ('groupId' in result && result.groupId === ''))) {
    return { ok, label: 'Проверил уже применённые изменения' }
  }
  if ((name === 'applyPlan' || name === 'changeWidgets' || name === 'saveNote' || name === 'changeEntries')
    && result && typeof result === 'object'
    && 'groupId' in result && typeof result.groupId === 'string' && result.groupId) {
    const summary = (await changesByMessage(pool, [messageId], timeZone, result.groupId)).get(messageId)
    const label = name === 'saveNote' ? summary?.details[0]?.label : summary?.changes[0]
    if (label) return { ok, label }
  }
  if (name === 'findEntries') {
    const items = (result as EntryPage | undefined)?.items
    if (items?.length && items.every(entry => entry.area === 'notes')) {
      if (items.every(entry => entry.folder)) return { ok, label: 'Проверил папки' }
      return { ok, label: items.some(entry => entry.folder) ? 'Проверил заметки и папки' : 'Проверил заметки' }
    }
    if (items?.length && items.every(entry => entry.area === 'planner')) return { ok, label: 'Проверил ежедневник' }
    if (items?.length && items.every(entry => entry.area === 'boards')) return { ok, label: 'Проверил доски' }
  }
  if (name === 'readEntry') {
    const entry = (result as EntryDetail | undefined)?.entry
    if (entry?.area === 'notes') return { ok, label: entry.folder ? 'Открыл папку' : 'Прочитал заметку' }
    if (entry?.area === 'planner') return { ok, label: 'Прочитал запись в ежедневнике' }
    if (entry?.area === 'boards') {
      const boardLabels = { board: 'Открыл доску', column: 'Открыл колонку', card: 'Прочитал карточку' }
      return { ok, label: boardLabels[boardEntryKind(entry)] }
    }
  }
  const report = name === 'periodSummary' ? periodReport(result as PeriodSummary, timeZone) : undefined
  return { ok, label: labels[name] ?? 'Готово', ...(report?.length && { report }) }
}

async function outcomes(pool: Pool, ids: string[], timeZone: string, agentGroupIds: string[] = []) {
  const [summaries, usage] = await Promise.all([
    changeSummaries(pool, ids, timeZone, { agentGroupIds }),
    usageByMessage(pool, ids.filter(id => !agentGroupIds.includes(id))),
  ])
  const results = new Map<string, TurnOutcome>()
  for (const id of ids) {
    const summary = summaries.get(id)
    results.set(id, { label: changeLabel(summary?.entries ?? []), details: summary?.details ?? [], usage: usage.get(id) })
  }
  return { summaries, results }
}

async function turnPage(pool: Pool, { before, limit }: z.infer<typeof page>, chatId: string) {
  // Курсор идёт по ходам, чтобы вопрос и ответ не попадали на разные страницы.
  const rows = await db(pool).select({
    id: messages.id, position: messages.position, text: messages.text, createdAt: messages.createdAt,
  }).from(messages)
    .where(and(eq(messages.role, 'user'), before ? lt(messages.position, before) : undefined, eq(messages.chatId, chatId)))
    .orderBy(desc(messages.position)).limit(limit + 1)
  const turns = rows.slice(0, limit)
  return { turns, ids: turns.map(row => row.id), nextBefore: rows.length > limit ? turns[limit - 1]!.position : null }
}

export async function journalPage(pool: Pool, input: unknown, timeZone: string, now = new Date()): Promise<JournalPage> {
  const { limit, before } = parse(page, input)
  // Один курсор для ходов чата и групп правок. У агента заголовок берём
  // из первого шага, который показываем в деталях.
  const { rows } = await db(pool).execute<{
    id: string, text: string, createdAt: Date | string, sectionName: string | null,
    cursor: number, groupEdit: boolean, agentName: string | null,
  }>(sql`
    with entries as not materialized (
      select m.id, coalesce(nullif(m.text, ''), 'Фото') as text, m.created_at as "createdAt", s.name as "sectionName",
        m.position::bigint * 2 as cursor, false as "groupEdit", null::text as "agentName"
      from ${messages} m join ${chats} c on c.id = m.chat_id left join ${sections} s on s.id = c.section_id
      where m.role = 'user' and m.status <> 'processing'
      union all
      select g.id, case
          when j.kind = 'record' then t.name
          when j.kind in ('goal', 'tag', 'section', 'collection', 'field', 'option', 'relation', 'template') then j.after->>'name'
          when j.kind = 'edge' then coalesce(r.name, 'Связь записей')
          when j.kind = 'chart' then j.after->>'title'
          when j.kind = 'widget' then 'Настройка обзора'
          when j.kind = 'entry' and j.after->>'clearedAt' is not null then 'Быстрая заметка'
          when j.kind = 'entry' and j.after->>'area' = 'notes' then coalesce(nullif(j.after->>'title', ''), 'Заметка')
          when j.kind = 'entry' and j.after->>'area' = 'boards' then j.after->>'title'
          when j.kind = 'entry' then coalesce(nullif(j.after->>'title', ''), 'Запись в ежедневнике')
          else coalesce(nullif(j.after->>'title', ''), 'Запись в памяти') end,
        g.created_at, coalesce(s.name, case
          when j.kind = 'entry' and j.after->>'area' = 'notes' then 'Заметки'
          when j.kind = 'entry' and j.after->>'area' = 'boards' then 'Доски'
          when j.kind = 'entry' then 'Ежедневник' else 'Профиль' end),
        g.position::bigint * 2 + 1, true, case when g.agent_key_id is not null then g.agent_name end
      from ${changeGroups} g
        join lateral (
          select j.kind, j.parent_id, j.after from ${journal} j
          where j.group_id = g.id and case
            when g.agent_key_id is not null then not (j.after ? 'setupStep')
              and not (j.kind = 'widget' and j.after @> '{"overviewMaterialization":true}')
            when j.kind = 'section' then j.before is null and not (j.after ? 'setupStep')
            when j.kind in ('collection', 'field', 'option') then not (j.after ? 'setupStep')
            else j.position = 0 and j.kind in ('rule', 'entry', 'tag', 'goal', 'record', 'widget') end
          order by j.position limit 1
        ) j on true
        left join ${relations} r on j.kind = 'edge' and r.id = j.parent_id
        left join ${fields} f on j.kind = 'option' and f.id = (j.after->>'fieldId')::uuid
        left join ${collections} t on t.id = case
          when j.kind = 'record' then j.parent_id
          when j.kind = 'field' then (j.after->>'collectionId')::uuid
          when j.kind = 'option' then f.collection_id
          when j.kind = 'relation' then (j.after->>'sourceCollectionId')::uuid
          when j.kind = 'edge' then r.source_collection_id end
        left join ${sections} s on s.id = case
          when j.kind in ('record', 'field', 'option', 'relation', 'edge') then t.section_id
          when j.kind = 'section' then (j.after->>'id')::uuid
          when j.kind in ('entry', 'tag') then j.parent_id else (j.after->>'sectionId')::uuid end
      where g.message_id is null and g.undo_of is null
    )
    select * from entries
    ${before ? sql`where ("createdAt", cursor) < (select "createdAt", cursor from entries where cursor = ${before})` : sql``}
    order by "createdAt" desc, cursor desc limit ${limit + 1}
  `)
  const turns = rows.slice(0, limit).map(row => ({ ...row, createdAt: new Date(row.createdAt) }))
  const nextBefore = rows.length > limit ? Number(turns[limit - 1]!.cursor) : null
  const days = turns.map(row => localDay(row.createdAt, timeZone))
  const agentGroupIds = turns.flatMap(row => row.agentName === null ? [] : [row.id])
  const [{ summaries, results }, totals] = await Promise.all([
    outcomes(pool, turns.map(row => row.id), timeZone, agentGroupIds), spending(pool, days, timeZone, now),
  ])
  return {
    items: turns.map((row, i) => {
      const summary = summaries.get(row.id)
      const outcome = results.get(row.id)!
      const text = row.groupEdit && summary?.entries.some(isHomeWidgetChange) ? 'Настройка Главной' : row.text
      return {
        messageId: row.id, sectionName: row.sectionName, text,
        ...(row.groupEdit && summary?.undo === 'available' && { manualGroupId: row.id }),
        ...(row.agentName !== null && { agentName: row.agentName }),
        createdAt: row.createdAt.toISOString(), day: days[i]!,
        outcome: row.agentName !== null && !outcome.details.length ? { ...outcome, details: [{ label: text }] } : outcome,
      }
    }),
    nextBefore, ...totals,
  }
}

const messagesPage = page.extend({ chatId: z.uuid().optional() })

type Links = { id: string, openMain: boolean, openSectionId: string | null, transitions: ChatTransition[] }

// Подписи отделены от неизменного текста предложения. Переименование раздела,
// завершение дочернего хода и отмена видны при повторном чтении всей страницы.
async function pageLinks(pool: Pool, rows: Links[], timeZone: string) {
  const links = new Map<string, Pick<MessageItem, 'transitions' | 'proposal'>>()
  const targets = new Map<string, ChatTransition[]>()
  for (const row of rows) {
    if (row.transitions.length) targets.set(row.id, row.transitions)
    else if (row.openMain || row.openSectionId) {
      targets.set(row.id, [{ sectionId: row.openMain ? null : row.openSectionId, draft: '' }])
    }
  }
  if (!targets.size) return links
  const ids = [...new Set([...targets.values()].flat().flatMap(t => t.sectionId ?? []))]
  const database = db(pool)
  const proposalIds = [...targets.keys()]
  const [names, deliveries, replaced] = await Promise.all([
    database.select().from(sections).where(inArray(sections.id, ids)),
    database.select({
      proposalId: proposalDeliveries.proposalId, sectionId: proposalDeliveries.sectionId, error: proposalDeliveries.error,
      messageId: proposalDeliveries.messageId, chatId: chats.id, status: messages.status,
      kind: messages.resultKind, text: messages.text, card: photoPlans.status,
    }).from(proposalDeliveries).leftJoin(messages, eq(messages.replyTo, proposalDeliveries.messageId))
      .leftJoin(photoPlans, eq(photoPlans.messageId, proposalDeliveries.messageId))
      .leftJoin(chats, and(eq(chats.id, messages.chatId), eq(chats.archived, false)))
      .where(inArray(proposalDeliveries.proposalId, proposalIds)),
    replacedParts(database, proposalIds),
  ])
  const bySection = new Map(names.map(row => [row.id, row]))
  const byPart = new Map(deliveries.map(row => [row.proposalId + '/' + row.sectionId, row]))
  const summaries = await changesByMessage(pool, deliveries.flatMap(row => row.messageId ?? []), timeZone)
  for (const [id, items] of targets) {
    const parts: ProposalPart[] = []
    const transitions = []
    for (const target of items) {
      const section = target.sectionId ? bySection.get(target.sectionId) : undefined
      if (!isDestination(target)) {
        if (!target.sectionId || (section && !section.archived)) {
          transitions.push({ ...target, name: section?.name ?? 'Главная' })
        }
        continue
      }
      const key = id + '/' + target.sectionId
      const delivery = byPart.get(key)
      const part: ProposalPart = { ...target, name: section?.name ?? 'Раздел', status: 'pending' }
      if (!delivery && replaced.has(key)) part.status = 'replaced'
      else if (delivery?.messageId) {
        if (section && !section.archived && delivery.chatId) part.chatId = delivery.chatId
        if (delivery.status === 'error' || delivery.kind === 'clarification') {
          part.status = delivery.status === 'error' ? 'error' : 'clarification'
          part.text = delivery.text ?? undefined
        }
        else if (delivery.status === 'done') {
          part.status = 'done'
          const label = changeLabel(summaries.get(delivery.messageId)?.entries ?? [])
          part.text = delivery.card === 'pending' ? 'нужно согласие на запись' : label[0]!.toLowerCase() + label.slice(1)
        }
        else part.status = 'processing'
      }
      else if (delivery?.error || !section || section.archived) {
        part.status = 'error'
        part.text = delivery?.error ?? 'Раздел в архиве.'
      }
      parts.push(part)
    }
    links.set(id, {
      transitions: transitions.length ? transitions : undefined,
      proposal: parts.length ? { id, parts } : undefined,
    })
  }
  return links
}

export async function messagePage(pool: Pool, input: unknown, timeZone: string): Promise<MessagePage> {
  const { chatId, ...cursor } = parse(messagesPage, input)
  const chat = await readChat(pool, chatId)
  if (!chat) return { chat, items: [], nextBefore: null }
  const { turns, ids, nextBefore } = await turnPage(pool, cursor, chat.id)
  if (!turns.length) return { chat, items: [], nextBefore: null }
  const rows = await db(pool).select({
    id: messages.id, chatId: messages.chatId, clientId: messages.clientId, text: messages.text, status: messages.status,
    openMain: messages.openMain, openSectionId: messages.openSectionId, transitions: messages.transitions, needsNewChat: messages.needsNewChat,
    targets: messages.targets,
    card: { id: photoPlans.id, status: photoPlans.status, details: photoPlans.details },
    suggestion: {
      title: ruleSuggestions.title, text: ruleSuggestions.text, sectionId: ruleSuggestions.sectionId,
      status: ruleSuggestions.status, enabled: ruleSuggestions.enabled,
    },
    role: messages.role, replyTo: messages.replyTo, position: messages.position, createdAt: messages.createdAt,
    confirmed: sql<boolean>`${messages.steps} @> '[{"name":"confirmProposal","ok":true}]'::jsonb`,
    // В старых шагах хранятся готовые подписи. Меняем только системные формулировки.
    steps: sql<StepSummary[]>`coalesce((select jsonb_agg(jsonb_build_object(
      'ok', (s->>'ok')::boolean, 'label', coalesce(case
        when s->>'name' = 'searchNotes' and s->>'label' = 'Проверил заметки' then ${labels.searchNotes}
        when s->>'name' = 'readNote' and s->>'label' = 'Прочитал заметку' then ${labels.readNote}
        when s->>'name' = 'saveNote' and s->>'label' = 'Сохранил заметку' then ${labels.saveNote}
        when s->>'name' = 'applyPlan' then regexp_replace(s->>'label', '^Добавил заметку(?= |$)', 'Добавил запись в памяти')
        else s->>'label' end, 'Проверил данные')) || CASE WHEN s->>'name' = 'periodSummary' AND s ? 'report'
          THEN jsonb_build_object('report', s->'report') ELSE '{}'::jsonb END)
      from jsonb_array_elements(${messages.steps}) s), '[]'::jsonb)`,
  }).from(messages).leftJoin(ruleSuggestions, eq(ruleSuggestions.messageId, messages.id))
    .leftJoin(photoPlans, eq(photoPlans.messageId, messages.replyTo))
    .where(and(eq(messages.chatId, chat.id), or(inArray(messages.id, ids), inArray(messages.replyTo, ids)))).orderBy(messages.position)
  const [{ summaries, results }, links, photos, targets] = await Promise.all([
    outcomes(pool, ids, timeZone), pageLinks(pool, rows, timeZone), photosForMessages(db(pool), rows.map(row => row.id)),
    targetsForHistory(pool, { chatId: chat.id, sectionId: chat.sectionId }, rows.filter(row => row.role === 'assistant' && row.status === 'done')),
  ])
  return {
    chat,
    items: rows.map(({ openMain: _main, openSectionId: _section, transitions: _transitions, targets: _targets, confirmed, suggestion, card, ...row }) => {
      const summary = row.replyTo ? summaries.get(row.replyTo) : undefined
      const link = links.get(row.id)
      const forwardingOnly = !summary && (confirmed || link?.proposal || card)
      return {
        ...row, createdAt: row.createdAt.toISOString(),
        ...link,
        ...(targets.has(row.id) && { targets: targets.get(row.id) }),
        ...(link?.proposal && row.replyTo && (photos.has(row.id) || photos.has(row.replyTo)) && { proposal: { ...link.proposal, withPhotos: true } }),
        ...(photos.has(row.id) && { photos: photos.get(row.id) }),
        ...(card && { photoPlan: card }),
        ruleSuggestion: summary?.undo === 'undone' ? undefined : suggestion ?? undefined,
        outcome: row.replyTo && row.status !== 'processing' && !forwardingOnly ? results.get(row.replyTo) : undefined,
        changes: summary?.changes ?? [], undo: row.status === 'processing' ? null : summary?.undo ?? null,
      }
    }),
    nextBefore,
  }
}
