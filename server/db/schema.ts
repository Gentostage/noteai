import { sql } from 'drizzle-orm'
import {
  boolean, check, date, index, integer, jsonb, numeric, pgSchema, primaryKey, text, timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { aggregateNames, fieldTypeNames } from '../../shared/fields'
import type { FieldValue } from '../../shared/fields'
import type { ComputedField, InsideField, Plan } from '../../shared/commands'
import type { GoalPeriod } from '../../shared/goal-period'
import type { StoredGoalQuery, GoalView } from '../../shared/goals'
import type { EventSpec } from '../../shared/events'
import type { CellValue, ChartMeta } from '../../shared/model'
import { widgetSizes, type WidgetBinding, type WidgetBlock, type WidgetStyle } from '../../shared/widgets'
import { replyKinds, type ChatTransition, type PhotoPlan, type StoredChatTarget } from '../../shared/chat'
import type { RuleItem, RuleSuggestion } from '../../shared/rules'
import { entryAreas, maxEntryRelations, type EntryBinding } from '../../shared/planner'
import { boardColors, maxCardTags } from '../../shared/boards'
import type { Reminder } from '../../shared/reminders'
import type { TableColumn } from '../../shared/table-columns'
import type { TableCondition } from '../../shared/query'
import type { ModelPricing } from '../assistant/pricing'

export const app = pgSchema('app')
export const data = pgSchema('data')
export const fieldType = app.enum('field_type', fieldTypeNames)
export const aggregate = app.enum('aggregate', aggregateNames)
export const kind = app.enum('change_kind', ['section', 'collection', 'field', 'option', 'relation', 'record', 'edge', 'chart', 'rule', 'widget', 'template', 'entry', 'goal', 'tag', 'table_filter'])

export const catalogState = app.table('catalog_state', {
  id: integer().primaryKey().default(1),
  version: integer().notNull().default(0),
}, t => [check('singleton', sql`${t.id} = 1`)])

// Последняя строка остаётся после истечения копии. По ней окна узнают о
// пропущенной замене, а напоминания — до какого момента не показывать старые сроки.
export const restorations = app.table('restorations', {
  id: uuid().primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const sidebarGroups = app.table('sidebar_groups', {
  id: text({ enum: ['tables', 'boards', 'notes'] }).primaryKey(),
  name: text().notNull(),
  version: integer().notNull().default(1),
  clientId: text('client_id'),
})

export const files = app.table('files', {
  id: uuid().primaryKey(),
  clientId: text('client_id').notNull().unique(),
  name: text().notNull(),
  type: text().notNull(),
  size: integer().notNull(),
  width: integer(),
  height: integer(),
  sha256: text().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('files_name_ci').on(sql`lower(${t.name})`),
  check('file_size', sql`${t.size} between 0 and 52428800`),
  check('file_dimensions', sql`(${t.width} is null and ${t.height} is null) or
    (${t.width} is not null and ${t.width} > 0 and ${t.height} is not null and ${t.height} > 0)`),
])

function namedObject() {
  return {
    id: uuid().primaryKey().defaultRandom(),
    name: text().notNull(),
    position: integer().generatedAlwaysAsIdentity(),
    archived: boolean().notNull().default(false),
    version: integer().notNull().default(1),
  }
}

export const sections = app.table('sections', {
  ...namedObject(),
  position: integer().generatedByDefaultAsIdentity(),
  hiddenOnHome: boolean('hidden_on_home').notNull().default(false),
  builtin: text({ enum: entryAreas }).unique(),
}, t => [
  uniqueIndex('active_section_name').on(sql`lower(${t.name})`).where(sql`not ${t.archived} and ${t.builtin} is null`),
])

const palette = sql.raw(boardColors.map(color => `'${color}'`).join(', '))
export const tags = app.table('tags', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  color: text({ enum: boardColors }).notNull(),
  version: integer().notNull().default(1),
  archived: boolean().notNull().default(false),
}, t => [
  uniqueIndex('active_tag_name').on(sql`lower(${t.name})`).where(sql`not ${t.archived}`),
  check('tag_name', sql`${t.name} ~ '[^[:space:]]' and char_length(${t.name}) <= 40`),
  check('tag_color', sql`${t.color} in (${palette})`),
])

const instant = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })
export const entries = app.table('entries', {
  id: uuid().primaryKey().defaultRandom(),
  area: text({ enum: entryAreas }).notNull().default('planner').references(() => sections.builtin),
  folder: boolean().notNull().default(false),
  parentId: uuid('parent_id').references((): AnyPgColumn => entries.id),
  position: integer().generatedByDefaultAsIdentity(),
  title: text().notNull().default(''),
  body: text().notNull().default(''),
  related: uuid().array().notNull().default(sql`'{}'::uuid[]`),
  tags: uuid().array().notNull().default(sql`'{}'::uuid[]`),
  important: boolean().notNull().default(false),
  dueDate: date('due_date'),
  shelvedAt: instant('shelved_at'),
  color: text({ enum: boardColors }),
  labelSectionId: uuid('label_section_id').references(() => sections.id),
  done: boolean(),
  doneAt: instant('done_at'),
  startDate: date('start_date'),
  endDate: date('end_date'),
  startAt: instant('start_at'),
  endAt: instant('end_at'),
  reminder: text().$type<Reminder>(),
  reminderVersion: integer('reminder_version').notNull().default(1),
  reminderSetAt: instant('reminder_set_at'),
  expiresAt: instant('expires_at'),
  checkedLines: integer('checked_lines').array(),
  clearedAt: instant('cleared_at'),
  version: integer().notNull().default(1),
  archived: boolean().notNull().default(false),
  createdBy: text('created_by', { enum: ['user', 'ai'] }).notNull().default('user'),
  createdAt: instant('created_at').notNull().defaultNow(),
  updatedAt: instant('updated_at').notNull().defaultNow(),
  pinned: boolean().notNull().default(false),
  template: boolean().notNull().default(false),
  editedAt: instant('edited_at'),
}, t => [
  check('entry_period', sql`(${t.startDate} is null or ${t.startAt} is null)
    and (${t.endDate} is null or (${t.startDate} is not null and ${t.endDate} >= ${t.startDate}))
    and (${t.endAt} is null or (${t.startAt} is not null and ${t.endAt} >= ${t.startAt}))`),
  check('entry_done', sql`(${t.done} is true) = (${t.doneAt} is not null)`),
  check('entry_reminder', sql`${t.reminder} is null or (${t.area} = 'planner' and (
    ${t.reminder} = 'off'
    or (${t.startDate} is not null and ${t.reminder} in ('morning', 'eve'))
    or (${t.startAt} is not null and ${t.reminder} in ('start', '5m', '15m', '30m', '1h', '1d'))))`),
  check('entry_length', sql`char_length(${t.body}) <= 100000 and char_length(${t.title}) <= 300`),
  check('entry_quick_root', sql`${t.expiresAt} is null or ${t.parentId} is null`),
  check('entry_folder', sql`not ${t.folder} or (${t.area} in ('notes', 'boards') and btrim(${t.title}) <> '' and ${t.body} = '')`),
  check('entry_pinned', sql`not ${t.pinned} or (${t.area} = 'notes' and not ${t.folder} and not ${t.archived})`),
  check('entry_template', sql`not ${t.template} or (${t.area} = 'notes' and not ${t.folder} and not ${t.archived})`),
  check('entry_area', sql`${t.area} = 'planner' or (${t.area} in ('notes', 'boards')
    and ${t.startDate} is null and ${t.startAt} is null and ${t.endDate} is null and ${t.endAt} is null
    and ${t.done} is null and ${t.doneAt} is null and ${t.checkedLines} is null
    and ${t.expiresAt} is null and ${t.clearedAt} is null)`),
  check('entry_board', sql`${t.area} <> 'boards' or (${t.title} ~ '[^[:space:]]'
    and ${t.labelSectionId} is null and ${t.reminderSetAt} is null and (${t.folder} or ${t.parentId} is not null))`),
  check('entry_related', sql`case
    when cardinality(${t.related}) = 0 then true
    when ${t.area} = 'boards' and not ${t.folder} and array_ndims(${t.related}) = 1 and array_lower(${t.related}, 1) = 1
      then cardinality(${t.related}) <= ${sql.raw(String(maxEntryRelations))} and array_position(${t.related}, null) is null
    else false end`),
  check('entry_card', sql`(${t.area} = 'boards' and not ${t.folder}) or
    (${t.dueDate} is null and ${t.shelvedAt} is null
      and (cardinality(${t.tags}) = 0 or (${t.area} = 'planner' and ${t.expiresAt} is null)
        or (${t.area} = 'notes' and not ${t.folder})))`),
  check('entry_important', sql`not ${t.important} or (${t.area} = 'planner' and ${t.expiresAt} is null)`),
  check('entry_tags', sql`case
    when cardinality(${t.tags}) = 0 then true
    when array_ndims(${t.tags}) = 1 and array_lower(${t.tags}, 1) = 1
      then cardinality(${t.tags}) <= ${sql.raw(String(maxCardTags))} and array_position(${t.tags}, null) is null
    else false end`),
  check('entry_column_color', sql`${t.color} is null or (${t.area} = 'boards' and ${t.folder}
    and ${t.parentId} is not null and ${t.color} in (${palette}))`),
  index('entry_due_date').on(t.dueDate).where(sql`not ${t.archived} and ${t.shelvedAt} is null and ${t.dueDate} is not null`),
  index('entry_area_order').on(t.area, t.position, t.id).where(sql`not ${t.archived}`),
  index('entry_children').on(t.parentId, t.position).where(sql`not ${t.archived}`),
  index('entry_board_related').using('gin', t.related).where(sql`${t.area} = 'boards' and not ${t.archived} and not ${t.folder}`),
  index('entry_notebook_recent').on(t.pinned, sql`coalesce(${t.editedAt}, ${t.updatedAt}) desc`, t.id)
    .where(sql`${t.area} = 'notes' and not ${t.folder} and not ${t.archived}`),
  index('entry_dates').on(t.startDate).where(sql`not ${t.archived} and ${t.startDate} is not null`),
  index('entry_times').on(t.startAt).where(sql`not ${t.archived} and ${t.startAt} is not null`),
  index('entry_expiry').on(t.expiresAt).where(sql`${t.expiresAt} is not null and ${t.clearedAt} is null`),
  index('entry_search').using('gin', sql`to_tsvector('russian'::regconfig, ${t.title} || ' ' || ${t.body})`).where(sql`not ${t.archived}`),
])

// Отдельно от редакторской версии. При отмене переноса вновь действует ответ на прежний срок.
export const entryReminders = app.table('entry_reminders', {
  entryId: uuid('entry_id').notNull().references(() => entries.id),
  reminderVersion: integer('reminder_version').notNull(),
  handledAt: instant('handled_at').notNull(),
  snoozedUntil: instant('snoozed_until'),
}, t => [
  primaryKey({ columns: [t.entryId, t.reminderVersion] }),
  check('reminder_snooze', sql`${t.snoozedUntil} > ${t.handledAt}`),
])

// Только для перевода parentId из снимков до 0019. Не участвует в связях [[…]].
export const legacyNoteFolders = app.table('legacy_note_folders', {
  noteId: uuid('note_id').primaryKey().references(() => entries.id),
  folderId: uuid('folder_id').notNull().unique().references(() => entries.id),
})

export const entryLinks = app.table('entry_links', {
  sourceId: uuid('source_id').notNull().references(() => entries.id),
  at: integer().notNull(),
  targetId: uuid('target_id').references(() => entries.id),
  headingAt: integer('heading_at'),
}, t => [
  primaryKey({ columns: [t.sourceId, t.at] }),
  index('entry_links_target').on(t.targetId),
  check('entry_link_heading', sql`${t.headingAt} between 1 and 298`),
])

export const collections = app.table('collections', {
  ...namedObject(),
  sectionId: uuid('section_id').notNull().references(() => sections.id),
  titleFieldId: uuid('title_field_id').references((): AnyPgColumn => fields.id),
  excludeFromTotalsFieldId: uuid('exclude_from_totals_field_id').references((): AnyPgColumn => fields.id),
  event: jsonb().$type<EventSpec>(),
  columns: jsonb().$type<TableColumn[]>(),
}, t => [uniqueIndex('active_collection_name').on(t.sectionId, sql`lower(${t.name})`).where(sql`not ${t.archived}`)])

export const fields = app.table('fields', {
  ...namedObject(),
  collectionId: uuid('collection_id').notNull().references(() => collections.id),
  type: fieldType().notNull(),
  unit: text(),
  aggregates: aggregate().array().notNull(),
  computed: jsonb().$type<ComputedField>(),
  required: boolean().notNull().default(false),
  inside: jsonb().$type<InsideField>(),
  targetCollectionId: uuid('target_collection_id').references(() => collections.id),
}, t => [
  uniqueIndex('active_field_name').on(t.collectionId, sql`lower(${t.name})`).where(sql`not ${t.archived}`),
  check('link_target', sql`(${t.type} = 'link') = (${t.targetCollectionId} is not null)`),
])

export const options = app.table('options', {
  ...namedObject(),
  fieldId: uuid('field_id').notNull().references(() => fields.id),
  color: text({ enum: boardColors }).notNull(),
}, t => [
  uniqueIndex('active_option_name').on(t.fieldId, sql`lower(${t.name})`).where(sql`not ${t.archived}`),
  check('option_color', sql`${t.color} in (${palette})`),
])

export const tableFilters = app.table('table_filters', {
  ...namedObject(),
  collectionId: uuid('collection_id').notNull().references(() => collections.id),
  filter: jsonb().$type<TableCondition[]>().notNull(),
  groupBy: uuid('group_by').references(() => fields.id),
}, t => [uniqueIndex('active_table_filter_name').on(t.collectionId, sql`lower(${t.name})`).where(sql`not ${t.archived}`)])

export const relations = app.table('relations', {
  ...namedObject(),
  sourceCollectionId: uuid('source_collection_id').notNull().references(() => collections.id),
  targetCollectionId: uuid('target_collection_id').notNull().references(() => collections.id),
}, t => [uniqueIndex('active_relation_name').on(t.sourceCollectionId, sql`lower(${t.name})`).where(sql`not ${t.archived}`)])

export const credentials = app.table('credentials', {
  id: integer().primaryKey().default(1),
  passwordHash: text('password_hash').notNull(),
  attempts: integer().notNull().default(0),
  windowStart: timestamp('window_start', { withTimezone: true }).notNull().defaultNow(),
}, t => [check('single_user', sql`${t.id} = 1`)])

export const sessions = app.table('sessions', {
  tokenHash: text('token_hash').primaryKey(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
})

export const rules = app.table('notes', {
  id: uuid().primaryKey().defaultRandom(),
  sectionId: uuid('section_id').references(() => sections.id),
  title: text().notNull().default(''),
  text: text().notNull(),
  enabled: boolean().notNull().default(true),
  createdBy: text('created_by').$type<RuleItem['createdBy']>().notNull().default('user'),
  position: integer().generatedAlwaysAsIdentity(),
  archived: boolean().notNull().default(false),
  version: integer().notNull().default(1),
}, t => [
  uniqueIndex('active_note_title').on(sql`lower(regexp_replace(${t.title}, '[[:space:]]+', '', 'g'))`)
    .where(sql`not ${t.archived} and ${t.sectionId} is null and ${t.title} <> ''`),
  uniqueIndex('active_section_note_title').on(t.sectionId, sql`lower(regexp_replace(${t.title}, '[[:space:]]+', '', 'g'))`)
    .where(sql`not ${t.archived} and ${t.sectionId} is not null and ${t.title} <> ''`),
  index('active_note_search').using('gin', sql`to_tsvector('russian'::regconfig, ${t.title} || ' ' || ${t.text})`).where(sql`not ${t.archived}`),
  check('note_created_by', sql`${t.createdBy} in ('user', 'ai')`),
])

export const chats = app.table('chats', {
  id: uuid().primaryKey().defaultRandom(),
  sectionId: uuid('section_id').references(() => sections.id),
  title: text().notNull(),
  archived: boolean().notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [index('chats_by_area').on(t.sectionId, t.updatedAt).where(sql`not ${t.archived}`)])

export type ChatStep = { name: string, ok: boolean, label?: string, result?: unknown }
export const messages = app.table('messages', {
  id: uuid().primaryKey().defaultRandom(),
  chatId: uuid('chat_id').notNull().references(() => chats.id),
  openSectionId: uuid('open_section_id').references(() => sections.id),
  openMain: boolean('open_main').notNull().default(false),
  transitions: jsonb().$type<ChatTransition[]>().notNull().default([]),
  targets: jsonb().$type<StoredChatTarget[]>().notNull().default([]),
  needsNewChat: boolean('needs_new_chat').notNull().default(false),
  position: integer().generatedAlwaysAsIdentity().unique(),
  clientId: text('client_id').unique(),
  role: text({ enum: ['user', 'assistant'] }).notNull(),
  text: text().notNull(),
  status: text({ enum: ['processing', 'done', 'error'] }).notNull().default('processing'),
  resultKind: text('result_kind', { enum: replyKinds }),
  replyTo: uuid('reply_to').unique().references((): AnyPgColumn => messages.id),
  steps: jsonb().$type<ChatStep[]>().notNull().default([]),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
}, t => [
  index('messages_by_chat').on(t.chatId, t.position),
  check('message_pair', sql`(${t.role} = 'user' and ${t.clientId} is not null and ${t.replyTo} is null)
    or (${t.role} = 'assistant' and ${t.clientId} is null and ${t.replyTo} is not null)`),
  check('message_status', sql`${t.status} in ('processing', 'done', 'error')`),
  check('message_result_kind', sql`${t.resultKind} is null or (
    ${t.role} = 'assistant' and ${t.status} = 'done' and ${t.resultKind} in ('saved', 'answer', 'clarification'))`),
])

export const messageFiles = app.table('message_files', {
  messageId: uuid('message_id').notNull().references(() => messages.id),
  fileId: uuid('file_id').notNull().references(() => files.id),
  position: integer().notNull(),
}, t => [
  primaryKey({ columns: [t.messageId, t.position] }),
  uniqueIndex('message_file_once').on(t.messageId, t.fileId),
  check('message_file_position', sql`${t.position} between 0 and 4`),
])

export const photoPlans = app.table('photo_plans', {
  id: uuid().primaryKey().defaultRandom(),
  messageId: uuid('message_id').notNull().unique().references(() => messages.id),
  sourceId: uuid('source_id').notNull().references(() => messages.id),
  schemaVersion: integer('schema_version').notNull(),
  commands: jsonb().$type<Plan>().notNull(),
  details: jsonb().$type<PhotoPlan['details']>().notNull(),
  fingerprint: text().notNull(),
  status: text().$type<PhotoPlan['status']>().notNull().default('pending'),
}, t => [check('photo_plan_status', sql`${t.status} in ('pending', 'accepted', 'declined', 'replaced', 'stale')`)])

export const transcriptions = app.table('transcriptions', {
  id: uuid().primaryKey().defaultRandom(),
  draftId: uuid('draft_id').notNull(),
  sectionId: uuid('section_id').references(() => sections.id),
  chatId: uuid('chat_id').references(() => chats.id),
  messageId: uuid('message_id').references(() => messages.id),
  model: text().notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  audioMs: integer('audio_ms').notNull(),
  outcome: text({ enum: ['pending', 'success', 'error', 'interrupted'] }).notNull().default('pending'),
  cost: numeric(),
}, t => [
  index('transcription_draft').on(t.draftId),
  index('transcription_chat').on(t.chatId),
  index('transcription_message').on(t.messageId),
  check('transcription_outcome', sql`${t.outcome} in ('pending', 'success', 'error', 'interrupted')`),
])

export const ruleSuggestions = app.table('rule_suggestions', {
  messageId: uuid('message_id').primaryKey().references(() => messages.id),
  title: text().notNull(),
  text: text().notNull(),
  sectionId: uuid('section_id').references(() => sections.id),
  enabled: boolean().notNull().default(true),
  status: text().$type<RuleSuggestion['status']>().notNull().default('pending'),
}, t => [check('rule_suggestion_status', sql`${t.status} in ('pending', 'accepted', 'declined')`)])

export const proposalDeliveries = app.table('proposal_deliveries', {
  proposalId: uuid('proposal_id').notNull().references(() => messages.id),
  sectionId: uuid('section_id').notNull().references(() => sections.id),
  messageId: uuid('message_id').unique().references(() => messages.id),
  error: text(),
}, t => [
  primaryKey({ columns: [t.proposalId, t.sectionId] }),
  check('delivery_result', sql`(${t.messageId} is null) <> (${t.error} is null)`),
])

export const modelRequests = app.table('model_requests', {
  id: uuid().primaryKey().defaultRandom(),
  messageId: uuid('message_id').notNull().references(() => messages.id),
  model: text().notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  durationMs: integer('duration_ms'),
  outcome: text({ enum: ['pending', 'success', 'error', 'interrupted'] }).notNull().default('pending'),
  input: integer(),
  cached: integer(),
  written: integer(),
  written30m: integer('written_30m'),
  written12h: integer('written_12h'),
  output: integer(),
  reasoning: integer(),
  pricing: jsonb().$type<ModelPricing>(),
  cost: numeric(),
}, t => [
  index('model_requests_message_id_idx').on(t.messageId),
  check('model_request_outcome', sql`${t.outcome} in ('pending', 'success', 'error', 'interrupted')`),
])

export const goals = app.table('goals', {
  ...namedObject(),
  sectionId: uuid('section_id').notNull().references(() => sections.id),
  query: jsonb().$type<StoredGoalQuery>().notNull(),
  period: jsonb().$type<GoalPeriod>().notNull(),
  direction: text({ enum: ['atMost', 'atLeast'] }).notNull(),
  currency: text(),
  unit: text(),
}, t => [
  uniqueIndex('active_goal_name').on(t.sectionId, sql`lower(${t.name})`).where(sql`not ${t.archived}`),
  check('goal_direction', sql`${t.direction} in ('atMost', 'atLeast')`),
])

export const goalTargets = app.table('goal_targets', {
  goalId: uuid('goal_id').notNull().references(() => goals.id),
  from: date('starts_on').notNull(),
  amount: numeric().notNull(),
}, t => [
  primaryKey({ columns: [t.goalId, t.from] }),
  check('goal_target_nonnegative', sql`${t.amount} >= 0`),
])

export const widgets = app.table('widgets', {
  id: uuid().primaryKey().defaultRandom(),
  sectionId: uuid('section_id').notNull().references(() => sections.id),
  title: text().notNull(),
  root: jsonb().$type<WidgetBlock>().notNull(),
  style: jsonb().$type<WidgetStyle>().notNull(),
  bindings: jsonb().$type<Record<string, WidgetBinding>>().notNull(),
  pinned: boolean().notNull().default(false),
  position: integer().notNull(),
  homePosition: integer('home_position'),
  homeSize: text('home_size', { enum: widgetSizes }),
  version: integer().notNull().default(1),
  archived: boolean().notNull().default(false),
  dismissed: boolean().notNull().default(false),
}, t => [index('widgets_in_section').on(t.sectionId, t.position)])

export const widgetTemplates = app.table('widget_templates', {
  id: uuid().primaryKey().defaultRandom(),
  sectionId: uuid('section_id').notNull().references(() => sections.id),
  name: text().notNull(),
  root: jsonb().$type<WidgetBlock>().notNull(),
  style: jsonb().$type<WidgetStyle>().notNull(),
  version: integer().notNull().default(1),
  archived: boolean().notNull().default(false),
}, t => [uniqueIndex('active_widget_template_name').on(t.sectionId, sql`lower(${t.name})`).where(sql`not ${t.archived}`)])

export const changeGroups = app.table('change_groups', {
  id: uuid().primaryKey().defaultRandom(),
  clientId: text('client_id').notNull().unique(),
  position: integer().generatedAlwaysAsIdentity().unique(),
  messageId: uuid('message_id').references(() => messages.id),
  agentKeyId: uuid('agent_key_id'),
  agentName: text('agent_name'),
  source: text().notNull(),
  schemaVersion: integer('schema_version').notNull(),
  refs: jsonb().$type<Record<string, string>>().notNull(),
  undoOf: uuid('undo_of').unique().references((): AnyPgColumn => changeGroups.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const agentCalls = app.table('agent_calls', {
  id: uuid().primaryKey().defaultRandom(),
  keyId: uuid('key_id').notNull(),
  keyName: text('key_name').notNull(),
  tool: text().notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  durationMs: integer('duration_ms').notNull(),
  responseBytes: integer('response_bytes').notNull(),
  outcome: text({ enum: ['ok', 'error', 'aborted', 'timeout'] }).notNull(),
  code: text(),
  reason: text(),
  collectionId: uuid('collection_id'),
  groupId: uuid('group_id').references(() => changeGroups.id),
  gap: jsonb().$type<{ wanted: string, workaround: string }>(),
}, t => [
  index('agent_calls_started_at_id').on(t.startedAt.desc(), t.id.desc()),
  check('agent_call_outcome', sql`${t.outcome} in ('ok', 'error', 'aborted', 'timeout')`),
  check('agent_call_metrics', sql`${t.durationMs} >= 0 and ${t.responseBytes} >= 0`),
])

export const noteEditRequests = app.table('note_edit_requests', {
  clientId: text('client_id').primaryKey(),
  editId: uuid('edit_id').notNull(),
  groupId: uuid('group_id').notNull().references(() => changeGroups.id),
  version: integer().notNull(),
}, t => [index('note_requests_by_edit').on(t.editId)])

export type Field = typeof fields.$inferSelect
export type FieldConversion = {
  rows: { id: string, version: number, deleted: boolean, value: FieldValue }[]
  options?: { id: string, version: number }[]
  created?: { id: string, name: string }[]
}
export type FormulaChange = {
  fieldId: string
  name: string
  created: boolean
  seedMarkers?: true
  rows: { id: string, label?: string, before: CellValue, after: CellValue, changed: boolean }[]
}
export type Relation = typeof relations.$inferSelect
export type InferredEventRoles = Pick<EventSpec, 'dateFieldId' | 'valueFieldId' | 'labelFieldId'>
type CollectionSnapshot = Omit<typeof collections.$inferSelect, 'columns'> & { columns?: TableColumn[] | null, inferredRoles?: InferredEventRoles }
type OptionSnapshot = Omit<typeof options.$inferSelect, 'color'> & { color?: (typeof boardColors)[number] }
export type CatalogObject = typeof sections.$inferSelect | CollectionSnapshot
  | (Field & { formulaChange?: FormulaChange, conversion?: FieldConversion }) | OptionSnapshot | Relation
type Allocation = { sourceId: string, allocated: FieldValue, remaining: FieldValue }
export type RecordSnapshot = {
  fileIds?: string[]
  recordBatch?: true
  allocation?: Allocation
  estimateRefresh?: true
  id: string
  version: number
  deleted: boolean
  values: Record<string, FieldValue>
}
export type EdgeSnapshot = {
  id: string
  version: number
  deleted: boolean
  sourceId: string
  targetId: string
}
export type Widget = typeof widgets.$inferSelect
type WidgetTemplate = typeof widgetTemplates.$inferSelect
export type Rule = typeof rules.$inferSelect
type RuleSnapshot = Omit<Rule, 'sectionId' | 'title' | 'enabled' | 'createdBy'>
  & Partial<Pick<Rule, 'sectionId' | 'title' | 'enabled' | 'createdBy'>>
// В снимках до миграции 0009 остаются исходные графики. Их тоже можно отменять.
// Прежние снимки журнала сохраняют форму записи на момент изменения.
type LaterEntryFields = 'pinned' | 'template' | 'editedAt' | 'related' | 'tags' | 'important' | 'dueDate' | 'shelvedAt' | 'color'
export type EntryLinkSnapshot = EntryBinding | { at: number, targetId: null, headingAt: number }
export type PlannerEntry = Omit<typeof entries.$inferSelect, LaterEntryFields>
  & Partial<Pick<typeof entries.$inferSelect, LaterEntryFields>> & { links?: EntryLinkSnapshot[] }
export type Tag = typeof tags.$inferSelect
export type SavedTableFilter = typeof tableFilters.$inferSelect
export type GoalSnapshot = typeof goals.$inferSelect & { targets: { from: string, amount: string }[] }
export type Snapshot = (CatalogObject | RecordSnapshot | EdgeSnapshot | ChartMeta | Widget | WidgetTemplate | RuleSnapshot | PlannerEntry | GoalSnapshot | Tag | SavedTableFilter)
  & { goalResults?: GoalView[] }

export const journal = app.table('journal', {
  groupId: uuid('group_id').notNull().references(() => changeGroups.id),
  position: integer().notNull(),
  kind: kind().notNull(),
  parentId: uuid('parent_id'),
  before: jsonb().$type<Snapshot>(),
  after: jsonb().$type<Snapshot>().notNull(),
}, t => [
  primaryKey({ columns: [t.groupId, t.position] }),
  index('journal_object_position').on(sql`(${t.after}->>'id')`, t.position),
])

export type Change = Omit<typeof journal.$inferSelect, 'groupId' | 'position'>
