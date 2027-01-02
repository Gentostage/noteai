import { sql } from 'drizzle-orm'
import type { Tx } from '../../db'
import { EngineError } from '../errors'

// У пустой ячейки нет значения для перевода, поэтому её версия не менялась.
// Нельзя вернуть старый ID в текст или в ссылку уже на другую таблицу.
export async function assertUnconverted(tx: Tx, fieldIds: string[], position: number) {
  if (!fieldIds.length) return
  const result = await tx.execute(sql`
    select 1 from app.change_groups g join app.journal j on j.group_id = g.id
    where g.position > ${position} and g.undo_of is null
      and j.kind = 'field' and j.before ? 'conversion'
      and j.after->>'id' = any(${sql.param([...new Set(fieldIds)])}::text[])
      and not exists (select 1 from app.change_groups u where u.undo_of = g.id)
    limit 1`)
  if (result.rows.length) {
    throw new EngineError('CONFLICT', 'Вид столбца изменился. Сначала отмените смену вида.')
  }
}
