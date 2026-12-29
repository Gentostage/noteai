import type { Pool } from 'pg'
import { EngineError } from '../engine/errors'

// Один сервер владеет очередью базы. Захватываем запрос до чтения его тела,
// чтобы долгая загрузка из прежнего окна не записалась после замены.
const requests = new WeakMap<Pool, number>()
const claimed = new WeakSet<Pool>()
const blocked = new WeakSet<Pool>()

// Фоновое чтение может подождать. Оно не занимает место запроса, мешающего восстановлению.
export const maintenanceActive = (pool: Pool) => claimed.has(pool)

function busy(): never {
  throw new EngineError('BUSY', 'Идёт восстановление архива. Дождитесь окончания и обновите страницу.')
}

export function beginRequest(pool: Pool) {
  if (claimed.has(pool)) busy()
  requests.set(pool, (requests.get(pool) ?? 0) + 1)
  return () => { requests.set(pool, requests.get(pool)! - 1) }
}

export function checkWritable(pool: Pool) {
  if (blocked.has(pool)) busy()
}

export async function exclusive<T>(pool: Pool, action: (blockWrites: () => void) => Promise<T>) {
  if (claimed.has(pool)) busy()
  if (requests.get(pool)) throw new EngineError('BUSY', 'Сейчас идёт изменение данных. Повторите после его завершения.')
  claimed.add(pool)
  try {
    // Уже принятый ход может ещё выполнять команды. Блокируем движок только
    // после проверки очереди под блокировкой PostgreSQL.
    return await action(() => { blocked.add(pool) })
  }
  finally {
    blocked.delete(pool)
    claimed.delete(pool)
  }
}
