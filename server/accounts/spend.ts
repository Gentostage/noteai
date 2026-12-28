import { addAbortListener } from 'node:events'
import type { Pool } from 'pg'
import { ModelAccessError, type ModelRequestAccess } from '../assistant/provider'
import { decryptKey } from './keys'

type SpendOptions = { apiKey?: string, secret?: string, now?: () => Date }
type Charge = { id: string, cost: string }
type AccountQueue = { tail: Promise<void>, unsettled?: Charge }
const queues = new WeakMap<Pool, Map<string, AccountQueue>>()

const thisMonth = `date_trunc('month', s.started_at at time zone a.time_zone)
  = date_trunc('month', $2::timestamptz at time zone a.time_zone)`

export async function monthlySpend(pool: Pool, accountId: string, now = new Date(), shared = true) {
  const { rows } = await pool.query<{ spent: string, incomplete: boolean }>(
    `select coalesce(sum(s.cost), 0)::text as spent, count(*) > count(s.cost) as incomplete
     from public.accounts a join public.spend s on s.account_id = a.id
     where a.id = $1 and s.shared = $3 and ${thisMonth}`, [accountId, now, shared],
  )
  return rows[0]!
}

async function waitForTurn(pool: Pool, accountId: string, signal: AbortSignal) {
  signal.throwIfAborted()
  let accounts = queues.get(pool)
  if (!accounts) queues.set(pool, accounts = new Map())
  let queue = accounts.get(accountId)
  if (!queue) accounts.set(accountId, queue = { tail: Promise.resolve() })
  const previous = queue.tail
  const { promise: done, resolve } = Promise.withResolvers<undefined>()
  const release = () => resolve(undefined)
  const tail = queue.tail = previous.then(() => done)
  void tail.then(() => {
    if (queue.tail === tail && !queue.unsettled) accounts.delete(accountId)
  })

  const cancellation = Promise.withResolvers<never>()
  const listener = addAbortListener(signal, () => cancellation.reject(signal.reason))
  try {
    await Promise.race([previous, cancellation.promise])
    signal.throwIfAborted()
    return { queue, release }
  }
  catch (error) {
    release()
    throw error
  }
  finally {
    listener[Symbol.dispose]()
  }
}

async function settle(pool: Pool, queue: AccountQueue) {
  const charge = queue.unsettled
  if (!charge) return
  await pool.query('update public.spend set cost = $2::numeric where id = $1 and cost is null', [charge.id, charge.cost])
  queue.unsettled = undefined
}

type AccountAccess = {
  enabled: boolean
  admin: boolean
  status: string
  shared_key: boolean
  monthly_limit: string | null
  key_cipher: string | null
  limit_reached: boolean
}

const accountingUnavailable = () => new ModelAccessError(
  'MODEL_ACCESS_UNAVAILABLE', 'Не удалось проверить доступ или учесть расход модели.',
)

/** У реестра один процесс. Очередь удерживает место до записи стоимости, без транзакции на время HTTP. */
export function requestAccess(pool: Pool, accountId: string, options: SpendOptions): ModelRequestAccess {
  const { apiKey: sharedKey, secret, now = () => new Date() } = options
  return async ({ priced, signal }) => {
    const { queue, release } = await waitForTurn(pool, accountId, signal)
    try {
      // Если запись сорвалась, сохраняем подтверждённую сумму перед следующим допуском.
      await settle(pool, queue)
      signal.throwIfAborted()
      const startedAt = now()
      const { rows: [account] } = await pool.query<AccountAccess>(
        `select enabled, admin, status, shared_key, monthly_limit, key_cipher,
                case when key_cipher is null and shared_key and monthly_limit is not null
                     then (select coalesce(sum(s.cost), 0) from public.spend s
                           where s.account_id = a.id and s.shared and ${thisMonth}) >= monthly_limit
                     else false end as limit_reached
         from public.accounts a where a.id = $1`, [accountId, startedAt],
      )
      if (!account?.enabled || account.status !== 'ready') {
        throw new ModelAccessError('MODEL_ACCESS_DISABLED', 'Доступ к модели для аккаунта закрыт.')
      }

      const shared = account.key_cipher === null
      let apiKey: string
      if (shared) {
        if (!account.shared_key || (!account.admin && account.monthly_limit === null) || !sharedKey?.trim()) {
          throw new ModelAccessError('MODEL_KEY_REQUIRED', 'Для работы модели нужен ключ OpenAI. Проверьте настройки аккаунта.')
        }
        if (account.limit_reached) {
          throw new ModelAccessError('MODEL_SPEND_LIMIT', 'Достигнут месячный предел расхода общего ключа OpenAI.')
        }
        if (account.monthly_limit !== null && !priced) {
          throw new ModelAccessError('MODEL_PRICE_UNKNOWN', 'Тариф модели неизвестен. Общий ключ с месячным пределом недоступен.')
        }
        apiKey = sharedKey.trim()
      }
      else {
        try {
          apiKey = decryptKey(account.key_cipher!, accountId, secret)
        }
        catch {
          throw new ModelAccessError('MODEL_KEY_UNAVAILABLE', 'Не удалось прочитать личный ключ OpenAI.')
        }
      }

      signal.throwIfAborted()
      const { rows: [receipt] } = await pool.query<{ id: string }>(
        'insert into public.spend (account_id, started_at, shared) values ($1, $2, $3) returning id',
        [accountId, startedAt, shared],
      )
      let finished = false
      return {
        apiKey,
        async finish(cost) {
          if (finished) return
          finished = true
          try {
            if (cost !== null) {
              queue.unsettled = { id: receipt!.id, cost }
              await settle(pool, queue)
            }
          }
          catch {
            throw accountingUnavailable()
          }
          finally {
            release()
          }
        },
      }
    }
    catch (error) {
      release()
      signal.throwIfAborted()
      throw error instanceof ModelAccessError ? error : accountingUnavailable()
    }
  }
}
