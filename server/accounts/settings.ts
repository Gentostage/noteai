import type { H3Event } from 'h3'
import { z } from 'zod'
import type { AccountInfo } from '../../shared/accounts'
import { hashPassword, passwordSchema } from '../auth/password'
import type { Peer } from '../auth/peer'
import { HttpError } from '../http/errors'
import { revokeAccountAgentKeys } from './agent-keys'
import { checkCurrentPassword, digest, expired, inRegistry, newPassword, privateToken, signOut, type Identity } from './auth'
import type { ServerOptions, UserInstances } from './instances'
import { canStoreKey, encryptKey } from './keys'
import { accountName, type Account } from './model'
import type { Registry } from './registry'
import { monthlySpend } from './spend'

const quota = z.int().positive().max(1_000_000)
const limit = z.string().regex(/^\d{1,9}(\.\d{1,6})?$/).refine(value => /[1-9]/.test(value))
const creation = z.strictObject({
  name: accountName, quotaMb: quota.default(500), sharedKey: z.boolean().default(false), monthlyLimit: limit.nullable().default(null),
})
const edit = z.strictObject({
  id: z.uuid(), quotaMb: quota.nullable().optional(), enabled: z.boolean().optional(),
  sharedKey: z.boolean().optional(), monthlyLimit: limit.nullable().optional(),
})
const settings = z.union([
  z.strictObject({ apiKey: z.string().trim().min(8).max(4096).nullable() }),
  z.strictObject({ timeZone: z.string().max(100).regex(/^[A-Za-z0-9_+/-]+$/) }),
  z.strictObject({ currentPassword: passwordSchema, newPassword }),
])
const notFound = () => new HttpError(404, 'NOT_FOUND', 'Пользователь не найден.')
const denied = () => new HttpError(403, 'FORBIDDEN', 'Для администратора это действие недоступно.')
const invalid = (message = 'Проверьте параметры аккаунта.') => new HttpError(400, 'VALIDATION', message)
function validateLimit(shared: boolean, value: string | null) {
  if (shared && !value) throw invalid('Укажите месячный предел общего ключа.')
  if (!shared && value !== null) throw invalid('Месячный предел возможен только для общего ключа.')
}

export function accountSettings(registry: Registry, instances: UserInstances, options: ServerOptions) {
  const { pool } = registry

  async function info(user: Account, own = true): Promise<AccountInfo> {
    const failed = user.status === 'failed'
    const usedBytes = failed ? 0 : await instances.usage(user)
    const spend = await monthlySpend(pool, user.id, new Date(), !user.key_cipher)
    return {
      id: user.id, name: user.name, admin: user.admin, enabled: user.enabled,
      pending: !user.admin && !user.password_hash, migrationFailed: failed,
      timeZone: user.time_zone, quotaMb: user.quota_mb, usedBytes,
      sharedKey: user.shared_key, monthlyLimit: user.monthly_limit, ...spend,
      key: user.key_cipher ? 'own' : user.shared_key && options.apiKey?.trim() ? 'shared' : 'none',
      ...(own && user.key_cipher && user.key_suffix && { keySuffix: user.key_suffix }),
      canSetKey: own && canStoreKey(options.secret),
    }
  }

  async function list() {
    const { rows } = await pool.query<Account>(`select * from accounts where status in ('ready','failed')
      order by admin desc, created_at, id`)
    const items: AccountInfo[] = []
    for (const user of rows) items.push(await info(user, false))
    return { items }
  }

  async function invite(input: unknown) {
    const { data } = creation.safeParse(input)
    if (!data) throw invalid('Проверьте имя, предел и квоту.')
    validateLimit(data.sharedKey, data.monthlyLimit)
    const token = privateToken()
    const { name } = await registry.create({ ...data, inviteHash: digest(token) })
    return { name, token }
  }

  async function reissue(input: unknown) {
    const { data } = z.strictObject({ id: z.uuid() }).safeParse(input)
    if (!data) throw invalid()
    const token = privateToken()
    const name = await inRegistry(pool, async client => {
      const { rows: [user] } = await client.query<Account>(`update accounts set password_hash=null,
        invite_hash=$2, invite_expires_at=now()+interval '7 days'
        where id=$1 and not admin and enabled and status='ready' returning name`, [data.id, digest(token)])
      if (!user) throw new HttpError(403, 'FORBIDDEN', 'Нельзя создать ссылку для этого аккаунта.')
      await client.query('delete from sessions where account_id=$1', [data.id])
      await revokeAccountAgentKeys(client, data.id)
      return user.name
    })
    await instances.stop(data.id)
    return { name, token }
  }

  async function update(input: unknown) {
    const { data } = edit.safeParse(input)
    if (!data || Object.keys(data).length === 1) throw invalid()
    await inRegistry(pool, async client => {
      const { rows: [user] } = await client.query<Account>(
        "select * from accounts where id=$1 and status in ('ready','failed') for update", [data.id])
      if (!user) throw notFound()
      if (user.admin && (data.enabled !== undefined || data.sharedKey !== undefined || data.monthlyLimit !== undefined)) throw denied()
      const shared = data.sharedKey ?? user.shared_key
      const monthly = data.monthlyLimit === undefined ? shared ? user.monthly_limit : null : data.monthlyLimit
      const quotaMb = data.quotaMb === undefined ? user.quota_mb : data.quotaMb
      if (!user.admin) {
        if (quotaMb === null) throw invalid('Укажите квоту.')
        validateLimit(shared, monthly)
      }
      await client.query('update accounts set quota_mb=$2,shared_key=$3,monthly_limit=$4,enabled=$5 where id=$1',
        [user.id, quotaMb, shared, monthly, data.enabled ?? user.enabled])
      if (data.enabled === false) await client.query('delete from sessions where account_id=$1', [user.id])
    })
    if (data.enabled === false) await instances.stop(data.id)
    else instances.get(data.id)?.api.accountChanged()
    return { ok: true }
  }

  async function change(event: H3Event, peer: Peer, session: Identity, input: unknown) {
    const { data } = settings.safeParse(input)
    if (!data) throw invalid('Проверьте настройки. Новый пароль от 8 знаков, не больше 1024 байт.')
    const { user, tokenHash } = session
    const { id } = user
    const current = instances.get(id)
    if ('apiKey' in data) {
      const cipher = data.apiKey ? encryptKey(data.apiKey, id, options.secret) : null
      await pool.query("update accounts set key_cipher=$2,key_suffix=$3 where id=$1 and enabled and status='ready'",
        [id, cipher, data.apiKey?.slice(-4) ?? null])
    }
    else if ('timeZone' in data) {
      const { timeZone } = data
      try { new Intl.DateTimeFormat('ru-RU', { timeZone }) }
      catch { throw invalid('Проверьте часовой пояс.') }
      if (!(await pool.query('select 1 from pg_timezone_names where name=$1', [timeZone])).rowCount) throw invalid('Проверьте часовой пояс.')
      if (current?.chat.busy() || current?.api.busy()) {
        throw new HttpError(409, 'BUSY', 'Смените часовой пояс после завершения текущей операции.')
      }
      await pool.query("update accounts set time_zone=$2 where id=$1 and enabled and status='ready'", [id, timeZone])
      current?.api.accountChanged()
      await instances.stop(id, false)
    }
    else {
      await checkCurrentPassword(pool, event, peer, user, data.currentPassword)
      const password = await hashPassword(data.newPassword)
      await inRegistry(pool, async client => {
        const { rowCount } = await client.query(`update accounts set password_hash=$3
          where id=$1 and password_hash=$2 and enabled and status='ready'`, [id, user.password_hash, password])
        if (!rowCount) throw expired()
        await client.query('delete from sessions where account_id=$1 and token_hash is distinct from $2', [id, tokenHash])
        // Текущий сеанс остаётся в приложении, но доставка на устройство требует нового согласия.
        await client.query('delete from push_subscriptions where session_hash=$1', [tokenHash])
      })
      instances.push.changed(id)
      current?.disconnect(tokenHash, true)
    }
    instances.get(id)?.api.accountChanged()
    const { rows: [updated] } = await pool.query<Account>("select * from accounts where id=$1 and enabled and status='ready'", [id])
    if (!updated) throw expired()
    return info(updated)
  }

  async function remove(event: H3Event, peer: Peer, session: Identity, input: unknown) {
    const { user } = session
    if (user.admin) throw denied()
    const { data } = z.strictObject({ password: passwordSchema }).safeParse(input)
    if (!data) throw invalid('Введите текущий пароль.')
    await checkCurrentPassword(pool, event, peer, user, data.password)
    // После этого шага нельзя открыть новый экземпляр, даже если операция
    // прервётся до удаления файлов. Завершить её сможет следующий запуск.
    const { rowCount } = await pool.query(`update accounts set enabled=false, status='deleting'
      where id=$1 and password_hash=$2 and not admin and enabled and status='ready'
        and exists(select from sessions where token_hash=$3 and account_id=$1 and expires_at>now())`,
    [user.id, user.password_hash, session.tokenHash])
    if (!rowCount) throw expired()
    await signOut(pool, event, peer, session)
    await instances.stop(user.id)
    await registry.delete(user)
    return { ok: true }
  }
  return { info, list, invite, reissue, update, change, remove }
}
