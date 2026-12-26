import type { Pool } from 'pg'
import type { EngineError } from '../engine/errors'
import { RejectedId } from '../engine/rejected-id'
import { specs } from './tools'

export async function toolFailure(pool: Pool, name: string, error: EngineError) {
  const { code, details } = error
  if (code !== 'SCOPE_VIOLATION') return { code, message: error.message, details }

  // Только имена, заданные сервером. В журнал не выводим сами аргументы,
  // исходный запрос, UUID или исключение драйвера.
  const command = details.command ?? specs.find(tool => tool.name === name)?.name ?? 'unknown'
  const commandIndex = details.commandIndex ?? 1
  const argument = details.argument ?? 'op'
  const location = { command, commandIndex, argument }
  const reason = error instanceof RejectedId ? await error.reason(pool).catch(() => 'unavailable') : 'restricted'
  console.warn('NoteAI', { code, ...location, reason })

  const hint = error instanceof RejectedId
    ? 'Этого ID нет в разделе для указанного аргумента. Возьми ID из каталога, справочников или runQuery. Проверь таблицу и исправь команду.'
    : error.message
  return {
    code, details: location,
    message: `Команда ${commandIndex} (${command}), аргумент ${argument}. ${hint} Не перенаправляй пользователя из-за ошибки инструмента.`,
  }
}
