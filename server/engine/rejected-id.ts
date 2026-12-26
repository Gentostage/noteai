import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db } from '../db'
import { EngineError } from './errors'

// Ни ID, ни результат диагностики не должны попадать в JSON инструмента.
// Для чата все причины отказа выглядят одинаково.
export class RejectedId extends EngineError {
  readonly #id: string
  readonly #section: string | null

  constructor(id: string, sectionId: string | null, argument: string) {
    super('SCOPE_VIOLATION', 'Объект или действие недоступны в этом чате.', { argument })
    this.#id = id.toLowerCase()
    this.#section = sectionId
  }

  // Вызывается только при отказе инструмента, уже после отката плана.
  // Владелец записи находится по индексу journal_object_position без
  // обхода пользовательских таблиц и чтения значений записей.
  async reason(pool: Pool) {
    const id = this.#id
    const { rows } = await db(pool).execute<{ local: boolean }>(sql`
      select section_id is not distinct from ${this.#section}::uuid as local from (
        select c.section_id from app.journal j join app.collections c on c.id = j.parent_id
          where j.kind = 'record' and j.after->>'id' = ${id}
        union all select id from app.sections where id = ${id}
        union all select section_id from app.collections where id = ${id}
        union all select c.section_id from app.fields f join app.collections c on c.id = f.collection_id where f.id = ${id}
        union all select c.section_id from app.options o join app.fields f on f.id = o.field_id
          join app.collections c on c.id = f.collection_id where o.id = ${id}
        union all select c.section_id from app.relations r join app.collections c on c.id = r.source_collection_id where r.id = ${id}
        union all select section_id from app.widgets where id = ${id}
        union all select section_id from app.widget_templates where id = ${id}
        union all select section_id from app.notes where id = ${id}
        union all select c.section_id from app.messages m join app.chats c on c.id = m.chat_id where m.id = ${id}
      ) as owner limit 1
    `)
    return !rows.length ? 'unknown' : rows[0]!.local ? 'wrong_collection' : 'foreign'
  }
}
