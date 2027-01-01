import { createHash, randomBytes } from 'node:crypto'
import { deleteCookie, getCookie, getHeader, getQuery, setCookie, setResponseHeader, type H3Event } from 'h3'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { localAccess } from '../auth/local-access'
import { hashPassword, passwordSchema, verifyPassword } from '../auth/password'
import { browserCheck, clientNetwork, type Peer } from '../auth/peer'
import { HttpError } from '../http/errors'
import { accountName, type Account } from './model'

const cookie = 'noteai_session'
const bearer = z.enum(['cookie', 'bearer']).default('cookie')
const loginSchema = z.strictObject({ name: accountName, password: passwordSchema, mode: bearer })
export const newPassword = passwordSchema.refine(s => [...s].length >= 8, 'Пароль должен содержать не менее 8 знаков.')
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const inviteSchema = z.strictObject({ token })
const acceptSchema = inviteSchema.extend({ password: newPassword, mode: bearer })
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export const privateToken = () => randomBytes(32).toString('base64url')
const dummyHash = 'scrypt$' + '0'.repeat(64) + '$' + '0'.repeat(128)
const cookieOptions = (peer: Peer) => ({ path: '/', httpOnly: true, sameSite: 'strict' as const, secure: peer.secure })
const denied = () => new HttpError(401, 'UNAUTHORIZED', 'Неверное имя или пароль.')
export const expired = () => new HttpError(401, 'SESSION_EXPIRED', 'Сессия истекла. Войдите по имени и паролю.')
const invalidInvite = () => new HttpError(410, 'INVALID_INVITE', 'Ссылка уже использована или устарела. Попросите новую.')

export type Identity = { user: Account, tokenHash: string | null, expiresAt: Date | null }

function requireReady(user: Account) {
  if (user.status === 'failed') {
    throw new HttpError(503, 'MIGRATION', 'Не удалось обновить базу. Обратитесь к администратору.')
  }
  if (!user.enabled || user.status !== 'ready') throw expired()
}

export async function inRegistry<T>(pool: Pool, action: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const result = await action(client)
    await client.query('commit')
    return result
  }
  catch (error) {
    await client.query('rollback')
    throw error
  }
  finally { client.release() }
}

// Счётчики отдельны. Общая блокировка адреса проверяется до выделения
// памяти под scrypt, в том числе для вымышленных имён.
async function countAttempt(pool: Pool, event: H3Event, bucket: string, maximum: number) {
  const { rows: [result] } = await pool.query<{ attempts: number, wait: number }>(`
    insert into login_attempts as a (bucket, attempts, window_start) values ($1,1,now())
    on conflict (bucket) do update set
      attempts = case when a.window_start <= now() - interval '15 minutes' then 1 else least(a.attempts + 1, $2::int + 1) end,
      window_start = case when a.window_start <= now() - interval '15 minutes' then now() else a.window_start end
    returning attempts, greatest(1, ceil(extract(epoch from window_start + interval '15 minutes' - now())))::int as wait`,
  [bucket, maximum])
  if (result!.attempts > maximum) {
    setResponseHeader(event, 'Retry-After', result!.wait)
    throw new HttpError(429, 'RATE_LIMITED', 'Слишком много попыток. Попробуйте позже.')
  }
}

export function countInvalidAgentAttempt(pool: Pool, event: H3Event, peer: Peer) {
  return countAttempt(pool, event, 'agent-ip:' + digest(clientNetwork(peer.address)), 20)
}

async function passwordAttempt(pool: Pool, event: H3Event, peer: Peer, name: string, password: string, own?: Account) {
  // Строгий предел действует для пары «имя и адрес». Иначе посторонний мог бы
  // держать вход закрытым, зная только имя. Общий предел имени сдерживает перебор с многих адресов.
  const byName = 'name:' + digest(name.toLowerCase())
  const network = clientNetwork(peer.address)
  const byPair = 'pair:' + digest(JSON.stringify([name.toLowerCase(), network]))
  const byAddress = 'ip:' + digest(network)
  await countAttempt(pool, event, byAddress, 20)
  await countAttempt(pool, event, byPair, 5)
  await countAttempt(pool, event, byName, 100)
  const user = own ?? (await pool.query<Account>('select * from accounts where lower(name) = lower($1)', [name])).rows[0]
  const valid = await verifyPassword(password, user?.password_hash ?? dummyHash)
  if (!valid || !user?.password_hash || !user.enabled) {
    if (own) throw new HttpError(403, 'INVALID_PASSWORD', 'Неверный текущий пароль.')
    throw denied()
  }
  requireReady(user)
  await pool.query('delete from login_attempts where bucket = $1', [byPair])
  await pool.query('update login_attempts set attempts = greatest(attempts - 1, 0) where bucket = any($1)', [[byAddress, byName]])
  return user
}

export function checkCurrentPassword(pool: Pool, event: H3Event, peer: Peer, user: Account, password: string) {
  return passwordAttempt(pool, event, peer, user.name, password, user)
}

async function issue(client: PoolClient, id: string) {
  const token = privateToken()
  const { rows } = await client.query<{ expires_at: Date }>(
    "insert into sessions(token_hash,account_id,expires_at) values ($1,$2,now()+interval '30 days') returning expires_at",
    [digest(token), id])
  return { token, expiresAt: rows[0]!.expires_at }
}

function signedIn(event: H3Event, peer: Peer, session: { token: string, expiresAt: Date }, mode: 'cookie' | 'bearer') {
  if (mode === 'bearer') return session
  const { expiresAt } = session
  setCookie(event, cookie, session.token, { ...cookieOptions(peer), expires: expiresAt })
  return { expiresAt }
}

export async function signIn(pool: Pool, event: H3Event, peer: Peer, input: unknown) {
  const { data } = loginSchema.safeParse(input)
  if (!data) throw new HttpError(400, 'VALIDATION', 'Укажите имя и пароль.')
  const user = await passwordAttempt(pool, event, peer, data.name, data.password)
  const session = await inRegistry(pool, async client => {
    // Между проверкой пароля и выдачей сессии доступ могли выключить.
    const { rowCount } = await client.query(
      "select id from accounts where id=$1 and password_hash=$2 and enabled and status='ready' for update",
      [user.id, user.password_hash])
    if (!rowCount) throw denied()
    return issue(client, user.id)
  })
  return signedIn(event, peer, session, data.mode)
}

async function inviteName(pool: Pool, hash: string) {
  const { rows } = await pool.query<{ name: string }>(
    "select name from accounts where invite_hash=$1 and invite_expires_at>now() and enabled and not admin and status='ready'", [hash])
  if (!rows[0]) throw invalidInvite()
  return rows[0]
}

export function showInvitation(pool: Pool, input: unknown) {
  const { data } = inviteSchema.safeParse(input)
  if (!data) throw invalidInvite()
  return inviteName(pool, digest(data.token))
}

export async function acceptInvitation(pool: Pool, event: H3Event, peer: Peer, input: unknown) {
  const { data } = acceptSchema.safeParse(input)
  if (!data) throw new HttpError(400, 'VALIDATION', 'Проверьте ссылку и пароль. Нужно от 8 знаков, не больше 1024 байт.')
  const hash = digest(data.token)
  await inviteName(pool, hash)
  const password = await hashPassword(data.password)
  const session = await inRegistry(pool, async client => {
    const { rows: [row] } = await client.query<{ id: string }>(`update accounts set
        password_hash=$2, invite_hash=null, invite_expires_at=null
      where invite_hash=$1 and invite_expires_at>now() and enabled and not admin and status='ready'
      returning id`, [hash, password])
    if (!row) throw invalidInvite()
    return issue(client, row.id)
  })
  return signedIn(event, peer, session, data.mode)
}

export async function identify(pool: Pool, event: H3Event, peer: Peer): Promise<Identity> {
  const auth = getHeader(event, 'authorization')
  if (auth === undefined) browserCheck(event, peer)
  const raw = auth === undefined ? getCookie(event, cookie) : /^Bearer +([^ ]+)$/i.exec(auth)?.[1]
  let identity: Identity
  if (raw !== undefined || auth !== undefined) {
    if (!raw || !token.safeParse(raw).success) {
      if (auth === undefined) deleteCookie(event, cookie, cookieOptions(peer))
      throw expired()
    }
    const tokenHash = digest(raw)
    const { rows: [user] } = await pool.query<Account & { expires_at: Date }>(
      'select a.*, s.expires_at from sessions s join accounts a on a.id=s.account_id where s.token_hash=$1 and s.expires_at>now()',
      [tokenHash])
    if (!user || !user.enabled) {
      // Не переключаем отозванную сессию на локального администратора в этом же запросе.
      if (auth === undefined) deleteCookie(event, cookie, cookieOptions(peer))
      throw expired()
    }
    identity = { user, tokenHash, expiresAt: user.expires_at }
  }
  else {
    if (!localAccess(event)) throw new HttpError(401, 'UNAUTHORIZED', 'Требуется вход.')
    const { rows: [user] } = await pool.query<Account>('select * from accounts where admin and enabled')
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', 'Сначала задайте пароль администратора.')
    identity = { user, tokenHash: null, expiresAt: null }
  }
  requireReady(identity.user)
  // Маркер окна может только запретить запрос. Выбор базы уже сделан сессией.
  const owner = getHeader(event, 'x-noteai-account')
  const expected = getQuery(event).account
  const legacyWindow = !owner && auth === undefined && getHeader(event, 'x-noteai-window') && event.method !== 'GET'
  if (legacyWindow || (owner !== undefined && owner !== identity.user.id) || (expected !== undefined && expected !== identity.user.id)) {
    throw new HttpError(409, 'ACCOUNT_CHANGED', 'В этом браузере уже другой аккаунт. Обновите страницу.')
  }
  return identity
}

export async function revalidate(pool: Pool, session: Identity) {
  const { rowCount } = await pool.query(`select 1 from accounts a where a.id=$1 and enabled and status='ready'
    and (a.admin and $2::text is null or exists (
      select 1 from sessions where token_hash=$2 and account_id=a.id and expires_at>now()))`,
  [session.user.id, session.tokenHash])
  if (!rowCount) throw expired()
}

export async function signOut(pool: Pool, event: H3Event, peer: Peer, session: Identity) {
  if (!session.tokenHash) throw new HttpError(403, 'FORBIDDEN', 'В локальном режиме нет сессии для выхода.')
  await pool.query('delete from sessions where token_hash=$1', [session.tokenHash])
  if (!getHeader(event, 'authorization')) deleteCookie(event, cookie, cookieOptions(peer))
}
