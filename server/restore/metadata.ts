import { getTableColumns, sql, type SQL } from 'drizzle-orm'
import type { PgTable } from 'drizzle-orm/pg-core'
import { boardColors } from '../../shared/boards'
import type { Tx } from '../db'
import * as app from '../db/schema'
import { relationTable, table } from '../engine/names'
import { invalid, rows, type Kind } from './format'
import { readManifest } from './manifest'
import type { Prepared } from './preview'

// Имена таблиц и их столбцов берём только из схемы приложения. Пропущенные
// служебные столбцы получат DEFAULT, а не значения от отправителя архива.
const destinations = {
  sidebarGroups: app.sidebarGroups,
  sections: app.sections,
  collections: app.collections,
  fields: app.fields,
  options: app.options,
  tableFilters: app.tableFilters,
  tags: app.tags,
  relations: app.relations,
  goals: app.goals,
  goalTargets: app.goalTargets,
  widgets: app.widgets,
  widgetTemplates: app.widgetTemplates,
  memory: app.rules,
  entries: app.entries,
  reminders: app.entryReminders,
  entryLinks: app.entryLinks,
  files: app.files,
  chats: app.chats,
  messages: app.messages,
  messageFiles: app.messageFiles,
  photoPlans: app.photoPlans,
  ruleSuggestions: app.ruleSuggestions,
  forwardedMessages: app.proposalDeliveries,
} satisfies Partial<Record<Kind, PgTable>>

const clearOnly = [
  app.modelRequests, app.transcriptions, app.changeGroups, app.journal, app.noteEditRequests, app.legacyNoteFolders,
  app.agentCalls,
]
const replace = [...Object.values(destinations), ...clearOnly]

export async function stageRows(tx: Tx, archive: Prepared, signal: AbortSignal) {
  // Большие массивы хранятся во временной таблице текущей транзакции.
  // Порядок свойств в JSON произвольный, записи могут идти раньше описания.
  await tx.execute(sql`create temp table restore_rows(kind text not null, item jsonb not null) on commit drop`)
  for await (const part of readManifest(archive.manifest, signal)) {
    if ('rows' in part && part.rows.length) {
      await tx.execute(sql`insert into restore_rows select ${part.key}, value
        from jsonb_array_elements(${JSON.stringify(part.rows)}::jsonb)`)
    }
  }
  await tx.execute(sql`create index on restore_rows (kind, (item->>'collectionId'))`)
  await tx.execute(sql`create unique index on restore_rows ((item->>'id'))
    where item ? 'id' and kind <> 'computed'`)
  await tx.execute(sql`create unique index on restore_rows ((item->>'collectionId'), (item->>'id'))
    where kind = 'computed'`)
  await tx.execute(sql`analyze restore_rows`)
}

export async function emptyContent(tx: Tx) {
  const links = await tx.select({ id: app.relations.id }).from(app.relations)
  const tables = await tx.select({ id: app.collections.id }).from(app.collections)
  const objects = [...links.map(r => relationTable(r.id)), ...tables.map(t => table(t.id))]
  // Одна команда удаляет и взаимные FK. CASCADE не нужен и мог бы затронуть чужие объекты.
  if (objects.length) await tx.execute(sql`drop table ${sql.join(objects, sql`, `)}`)
  await tx.execute(sql`truncate table ${sql.join(replace, sql`, `)} restart identity`)
}

const overrides: Partial<Record<keyof typeof destinations, Record<string, SQL | null>>> = {
  collections: { titleFieldId: null, excludeFromTotalsFieldId: null },
  fields: { required: sql`coalesce(item->'required', 'false'::jsonb)` },
  files: { clientId: sql`gen_random_uuid()` },
  entries: {
    reminderVersion: sql`coalesce(item->'reminderVersion', '1'::jsonb)`,
    pinned: sql`coalesce(item->'pinned', 'false'::jsonb)`,
    template: sql`coalesce(item->'template', 'false'::jsonb)`,
    editedAt: sql`coalesce(item->'editedAt', item->'updatedAt')`,
    related: sql`coalesce(item->'related', '[]'::jsonb)`,
    tags: sql`coalesce(item->'tags', '[]'::jsonb)`,
    important: sql`coalesce(item->'important', 'false'::jsonb)`,
  },
  reminders: { reminderVersion: sql`(select reminder_version from app.entries where id = (item->>'entryId')::uuid)` },
  messages: {
    clientId: sql`case when item->>'role' = 'user' then gen_random_uuid() end`,
    needsNewChat: sql`coalesce(item->'needsNewChat', 'false'::jsonb)`,
    targets: sql`coalesce(item->'targets', '[]'::jsonb)`,
  },
  photoPlans: {
    id: sql`coalesce((item->>'id')::uuid, gen_random_uuid())`,
    schemaVersion: sql`coalesce(item#>'{pending,schemaVersion}', '0'::jsonb)`,
    commands: sql`coalesce(item#>'{pending,commands}', '[]'::jsonb)`,
    fingerprint: sql`coalesce(item#>>'{pending,fingerprint}', '')`,
    // В формате 1 не было команд. Не превращаем показанную карточку в действующее разрешение.
    status: sql`case when item->>'status' = 'pending' and item->>'pending' is null then 'stale' else item->>'status' end`,
  },
  forwardedMessages: {
    error: sql`case when item->>'messageId' is null then coalesce(item->>'error', 'Сообщение не отправлено.') end`,
  },
}

async function insertRows(tx: Tx, key: keyof typeof destinations) {
  const destination = destinations[key]
  const columns = getTableColumns(destination as PgTable)
  const custom = overrides[key] ?? {}
  const names: SQL[] = []
  const properties: SQL[] = []
  for (const [prop, column] of Object.entries(columns)) {
    if (custom[prop] === null || (!custom[prop] && !Object.hasOwn(rows[key].shape, prop))) continue
    names.push(sql`${sql.identifier(column.name)}`)
    properties.push(sql`${column.name}::text, ${custom[prop] ?? sql`item->${prop}::text`}`)
  }
  const list = sql.join(names, sql`, `)
  await tx.execute(sql`insert into ${destination} (${list}) overriding system value
    select ${list} from restore_rows s
    cross join lateral jsonb_populate_record(null::${destination}, jsonb_build_object(${sql.join(properties, sql`, `)})) as data
    where s.kind = ${key}`)
  if (columns.position?.generatedIdentity) {
    // В отличие от setval, RESTART откатывается вместе с транзакцией.
    const { rows } = await tx.execute<{ next: number }>(sql`select greatest(coalesce(max(position),0),0) + 1 as next from ${destination}`)
    await tx.execute(sql`alter table ${destination} alter column position restart with ${sql.raw(String(rows[0]!.next))}`)
  }
}

export async function restoreMetadata(tx: Tx, archive: Prepared) {
  if (archive.info.formatVersion < 4) {
    // Как в миграции 0032. Порядок элементов в файле не влияет на цвет.
    await tx.execute(sql`with ordered as (
      select item->>'id' as id, row_number() over (
        partition by item->>'fieldId' order by (item->>'position')::int, item->>'id'
      ) - 1 as n from restore_rows where kind = 'options'
    )
    update restore_rows s set item = s.item || jsonb_build_object('color',
      (${sql.param(boardColors)}::text[])[1 + (ordered.n % ${boardColors.length}::int)::int])
    from ordered where s.kind = 'options' and s.item->>'id' = ordered.id and not (s.item ? 'color')`)
  }
  for (const key of Object.keys(destinations) as (keyof typeof destinations)[]) await insertRows(tx, key)
  await tx.execute(sql`update app.catalog_state set version = ${archive.info.schemaVersion}`)
  await tx.execute(sql`update app.collections c set
    title_field_id = (s.item->>'titleFieldId')::uuid,
    exclude_from_totals_field_id = (s.item->>'excludeFromTotalsFieldId')::uuid
    from restore_rows s where s.kind = 'collections' and c.id = (s.item->>'id')::uuid`)
  // В прежнем архиве отсутствуют оба объекта. В новом ожидаем их парой,
  // чтобы при повреждении не подменить ID раздела чата или название группы.
  const { rows: [boards] } = await tx.execute<{ section: boolean, sidebar: boolean }>(sql`select
    exists (select from app.sections where builtin = 'boards') as section,
    exists (select from app.sidebar_groups where id = 'boards') as sidebar`)
  if (!boards!.section && !boards!.sidebar) {
    await tx.execute(sql`insert into app.sections (name, builtin, position, hidden_on_home) values ('Доски', 'boards', -2, true)`)
    await tx.execute(sql`insert into app.sidebar_groups (id, name) values ('boards', 'Доски')`)
    if (!archive.hasSidebarGroups) {
      await tx.execute(sql`insert into app.sidebar_groups (id, name) values ('tables', 'Таблицы'), ('notes', 'Заметки')`)
    }
  }
  const { rows } = await tx.execute(sql`select 1 where
    (select count(*) from app.sections where builtin is not null and not archived and hidden_on_home) <> 3
    or (select count(*) from app.sidebar_groups) <> 3
    or exists (select from app.sections s join app.collections c on s.id = c.section_id where s.builtin is not null)
    or exists (select from restore_rows where kind = 'dismissedOverviews' group by item->>'sectionId' having count(*) > 1)`)
  if (rows.length) invalid('Проверьте встроенные разделы и настройки панели в архиве.')
}

export async function restoreDismissed(tx: Tx) {
  // Для намеренно пустого обзора важен лишь признак. Удалённые карточки в экспорт не входят.
  await tx.execute(sql`insert into app.widgets(section_id, title, root, style, bindings, position, archived, dismissed)
    select (s.item->>'sectionId')::uuid, '', '{}', '{}', '{}', 0, true, true
    from restore_rows s where s.kind = 'dismissedOverviews'`)
}
