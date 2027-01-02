import { sql } from 'drizzle-orm'
import { entryTokens, validHeadingAt } from '../../shared/entry-links'
import type { Tx } from '../db'
import { indexLegacyCells } from '../engine/entry-links'
import { checkEntryTree } from '../engine/entry-tree'
import { pages } from '../export/staging'
import { checkPhotos } from '../files/photos'
import { invalid } from './format'
import type { Prepared } from './preview'

export async function validateDocuments(tx: Tx, archive: Prepared, signal: AbortSignal) {
  await checkEntryTree(tx, 'archive', archive.info.timeZone)
  const bad = await tx.execute(sql`select 1 where
    exists (select from app.entry_links l join app.entries e on e.id = l.target_id where e.folder or e.area = 'boards')
    or exists (select from app.entry_reminders r join app.entries e on e.id = r.entry_id where e.area <> 'planner')
    or exists (select from app.entries e join app.sections s on e.label_section_id = s.id where s.builtin is not null)`)
  if (bad.rows.length) invalid('Проверьте назначение ссылок, меток и напоминаний в записях.')
  // Архив не содержит удалённых документов. Их ID в списке могут остаться.
  const related = await tx.execute(sql`select 1 where exists (
    select from app.entries card join app.entries target on target.id = any(card.related)
    where card.area = 'boards' and (target.folder or target.area = 'boards'))`)
  if (related.rows.length) invalid('Карточку можно связать только с заметкой или делом.')
  const links = sql`select id, body, array(select json_build_object('at', l.at, 'headingAt', l.heading_at)
      from app.entry_links l where l.source_id = e.id order by l.at) as bindings
    from app.entries e where body like '%[[%' or exists (select from app.entry_links l where l.source_id = e.id)`
  for await (const batch of pages<{ id: string, body: string, bindings: { at: number, headingAt: number | null }[] }>(tx, signal, links, 16)) {
    for (const { id, body, bindings } of batch) {
      const tokens = archive.info.formatVersion < 8 && body.includes('\\|')
        ? await indexLegacyCells(tx, id, body) : entryTokens(body)
      if (tokens.length !== bindings.length || bindings.some(({ at, headingAt }, i) =>
        at !== tokens[i]!.at || (headingAt !== null && !validHeadingAt(tokens[i]!.title, headingAt)))) {
        invalid('Ссылки в архиве не совпадают с текстом записей.')
      }
    }
  }

  const conversations = await tx.execute(sql`select 1 where
    exists (select from app.messages m join app.messages p on p.id = m.reply_to
      where p.chat_id <> m.chat_id or p.role <> 'user' or p.position >= m.position)
    or exists (select from app.messages m, lateral jsonb_array_elements(m.transitions) t
      where (t->>'sectionId') is not null and not exists (select from app.sections s where s.id = (t->>'sectionId')::uuid))
    or exists (select from app.photo_plans p join app.messages m on m.id = p.message_id join app.messages s on s.id = p.source_id
      where m.chat_id <> s.chat_id or m.role <> 'user' or s.role <> 'user'
        or not exists (select from app.message_files f where f.message_id = s.id))
    or exists (select from app.proposal_deliveries d join app.messages p on p.id = d.proposal_id
      join app.chats c on c.id = p.chat_id left join app.messages m on m.id = d.message_id
      left join app.chats t on t.id = m.chat_id
      where c.section_id is not null or p.role <> 'assistant' or (m.id is not null and t.section_id is distinct from d.section_id))
    or exists (select from app.rule_suggestions r join app.messages m on m.id = r.message_id join app.chats c on c.id = m.chat_id
      where m.role <> 'assistant' or (r.section_id is not null and c.section_id is distinct from r.section_id))`)
  if (conversations.rows.length) invalid('Связи сообщений в архиве повреждены.')
  const photos = sql`select distinct file_id as id from app.message_files`
  for await (const batch of pages<{ id: string }>(tx, signal, photos, 5)) {
    await checkPhotos(tx, batch.map(row => row.id), archive.store)
  }
  // Импорт ни при каких условиях не ставит старое сообщение в очередь.
  await tx.execute(sql`update app.messages set status = 'error',
    text = case when role = 'assistant' then 'В архив попал незавершённый ход. Проверьте данные перед повтором.' else text end
    where status = 'processing'`)
}
