import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { ToolCall } from './provider'

// Кнопка ссылается на один неудачный ход. Повторные нажатия дают тот же clientId.
export function retryTarget(clientId?: string | null) {
  if (!clientId?.startsWith('retry:')) return
  const parsed = z.uuid().safeParse(clientId.slice(6))
  return parsed.success && clientId === 'retry:' + parsed.data.toLowerCase() ? parsed.data : undefined
}

// Ответ не участвует ни в проверке команды, ни в ключе повтора. Вложенные поля не трогаем.
export function toolArguments(call: ToolCall): { args: unknown, reply?: unknown } {
  const input: unknown = JSON.parse(call.arguments)
  if (input && typeof input === 'object' && 'reply' in input
    && (call.name === 'applyPlan' || call.name === 'changeEntries' || call.name === 'saveNote')) {
    const { reply, ...args } = input
    return { args, reply }
  }
  return { args: input }
}

export function callKey(call: ToolCall) {
  let args
  try { args = toolArguments(call).args }
  catch { return '' }
  const normalized = JSON.stringify(args, (key, value) => {
    if (key === 'expectedSchemaVersion') return undefined
    return value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
      : value
  })
  return createHash('sha256').update(call.name).update('\n').update(normalized).digest('hex')
}

type Applied = {
  groupId: string
  schemaVersion: number
  refs: Record<string, string>
  clientId: string
}

// Группа и её ключ фиксируются одной транзакцией, даже при остановке до записи шага.
export async function previousAttempts(pool: Pool, chatId: string, clientId?: string | null) {
  const id = retryTarget(clientId)
  if (!id) return []
  const { rows } = await pool.query<Applied>(`
    WITH RECURSIVE attempts AS (
      SELECT id, client_id FROM app.messages
      WHERE id = $1 AND chat_id = $2 AND role = 'user' AND status = 'error'
      UNION
      SELECT m.id, m.client_id FROM attempts a JOIN app.messages m ON a.client_id = 'retry:' || m.id::text
      WHERE m.chat_id = $2 AND m.role = 'user' AND m.status = 'error'
    )
    SELECT g.id AS "groupId", g.schema_version AS "schemaVersion", g.refs, g.client_id AS "clientId"
    FROM app.change_groups g JOIN attempts a ON a.id = g.message_id
    WHERE NOT EXISTS (SELECT 1 FROM app.change_groups u WHERE u.undo_of = g.id)
    ORDER BY g.position`, [id, chatId])
  return rows
}
