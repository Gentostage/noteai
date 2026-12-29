import type { Pool } from 'pg'
import { z } from 'zod'
import { digest, expired, inRegistry, type Identity } from '../accounts/auth'
import { canStoreKey, decryptKey, encryptKey } from '../accounts/keys'
import { HttpError } from '../http/errors'
import { generateVapid, readSubscription, type PushKeys } from './transport'

// Отдельный контекст шифрования, который не может быть ID аккаунта.
const owner = 'noteai/web-push/vapid'
export async function vapidKeys(pool: Pool, secret?: string): Promise<PushKeys | null> {
  if (!canStoreKey(secret)) return null
  const read = async () => (await pool.query<{ public_key: string, private_cipher: string }>(
    'select public_key, private_cipher from push_vapid')).rows[0]
  let saved = await read()
  if (!saved) {
    const keys = generateVapid()
    await pool.query('insert into push_vapid(public_key,private_cipher) values ($1,$2) on conflict do nothing',
      [keys.publicKey, encryptKey(keys.privateKey, owner, secret)])
    saved = await read()
  }
  return { publicKey: saved!.public_key, privateKey: decryptKey(saved!.private_cipher, owner, secret) }
}

// Владелец и срок сессии проверяются заново при каждой попытке доставки.
export const activeDevices = `
  from push_subscriptions p join sessions s on s.token_hash=p.session_hash join accounts a on a.id=s.account_id
  where a.enabled and a.status='ready' and s.expires_at>now() and (p.expires_at is null or p.expires_at>now())`

export async function pushStatus(pool: Pool, session: Identity, publicKey?: string) {
  const { rows: [device] } = await pool.query<{ id: string, endpoint: string, p256dh: string, auth: string }>(
    `select p.id,p.endpoint,p.p256dh,p.auth ${activeDevices} and a.id=$1 and s.token_hash=$2`, [session.user.id, session.tokenHash])
  return {
    publicKey: session.tokenHash && publicKey || null,
    subscriptionId: device?.id ?? null,
    subscriptionHash: device ? digest([device.endpoint, device.p256dh, device.auth].join('\n')) : null,
  }
}

export async function subscribe(pool: Pool, session: Identity, input: unknown, host?: string) {
  if (!session.tokenHash) throw new HttpError(403, 'NO_SESSION', 'Для уведомлений войдите с паролем.')
  const { endpoint, keys, expirationTime } = await readSubscription(input)
  const site = host && URL.parse('https://' + host)
  if (!site || site.host !== host.toLowerCase()) throw new HttpError(400, 'VALIDATION', 'Проверьте адрес сайта.')
  await inRegistry(pool, async client => {
    const { rowCount } = await client.query(`select 1 from accounts a join sessions s on s.account_id=a.id
      where a.id=$1 and a.enabled and a.status='ready' and s.token_hash=$2 and s.expires_at>now()
      and a.password_hash is not distinct from $3 for update of a, s`, [session.user.id, session.tokenHash, session.user.password_hash])
    if (!rowCount) throw expired()
    const { rows: [old] } = await client.query('select * from push_subscriptions where session_hash=$1', [session.tokenHash])
    const until = expirationTime ? new Date(expirationTime) : null
    if (old && old.endpoint === endpoint && old.p256dh === keys.p256dh && old.auth === keys.auth) {
      await client.query('update push_subscriptions set expires_at=$2 where id=$1', [old.id, until])
      return
    }
    if (old) await client.query('delete from push_subscriptions where id=$1', [old.id])
    // Истёкший сеанс может ещё ждать плановой очистки. Его адрес уже свободен.
    await client.query(`delete from push_subscriptions p using sessions s where p.session_hash=s.token_hash
      and p.endpoint=$1 and (s.expires_at<=now() or p.expires_at<=now())`, [endpoint])
    const saved = await client.query(`insert into push_subscriptions(session_hash,endpoint,p256dh,auth,subject,expires_at)
      values ($1,$2,$3,$4,$5,$6) on conflict (endpoint) do nothing`,
    [session.tokenHash, endpoint, keys.p256dh, keys.auth, site.origin, until])
    if (!saved.rowCount) throw new HttpError(409, 'PUSH_CONFLICT', 'Не удалось сохранить подписку. Отключите её в браузере и включите снова.')
  })
}

const remove = z.strictObject({ subscriptionId: z.uuid() })
export async function unsubscribe(pool: Pool, session: Identity, input: unknown) {
  const { data } = remove.safeParse(input)
  if (!data) throw new HttpError(400, 'VALIDATION', 'Укажите подписку этого устройства.')
  await pool.query('delete from push_subscriptions where session_hash=$1 and id=$2', [session.tokenHash, data.subscriptionId])
}
