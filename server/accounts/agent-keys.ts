import { getHeader, type H3Event } from 'h3'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import type { AgentAccess, AgentKey } from '../../shared/agent-keys'
import type { Peer } from '../auth/peer'
import { HttpError } from '../http/errors'
import { countInvalidAgentAttempt, digest, expired, inRegistry, privateToken, type Identity } from './auth'
import { accountName, type Account } from './model'

const access = z.enum(['read', 'write'])
export const containsAgentToken = (value: string) => /nai_[\w-]{43}/.test(value)
const creation = z.strictObject({ name: accountName.refine(name => !containsAgentToken(name)), access })
const edit = z.union([
  z.strictObject({ id: z.uuid(), access }),
  z.strictObject({ id: z.uuid(), revoke: z.literal(true) }),
])
const invalid = () => new HttpError(400, 'VALIDATION', 'Проверьте параметры ключа агента.')
const denied = () => new HttpError(401, 'UNAUTHORIZED', 'Требуется действующий ключ агента.')

type AgentKeyIdentity = Pick<AgentKey, 'id' | 'name' | 'access'>
type AgentKeyRow = AgentKeyIdentity & { suffix: string, created_at: Date, last_used_at: Date | null }
const keyColumns = 'id, name, access, suffix, created_at, last_used_at'
const activeKeys = `from agent_keys k join accounts a on a.id=k.account_id
  where k.revoked_at is null and a.enabled and a.status='ready'`

function keyInfo(row: AgentKeyRow): AgentKey {
  const { id, name, access, suffix, created_at, last_used_at } = row
  return { id, name, access, suffix, createdAt: created_at.toISOString(), lastUsedAt: last_used_at?.toISOString() ?? null }
}

export async function listAgentKeys(pool: Pool, accountId: string): Promise<AgentKey[]> {
  const { rows } = await pool.query<AgentKeyRow>(`select ${keyColumns} from agent_keys
    where account_id=$1 and revoked_at is null order by created_at desc, id`, [accountId])
  return rows.map(keyInfo)
}

async function lockOwner(client: PoolClient, session: Identity) {
  // Блокировка аккаунта сериализует выдачу ключей, смену пароля и отключение.
  const { rows: [account] } = await client.query<{ admin: boolean }>(`select admin from accounts
    where id=$1 and enabled and status='ready' and password_hash is not distinct from $2 for update`,
  [session.user.id, session.user.password_hash])
  if (!account) throw expired()
  if (account.admin && session.tokenHash === null) return
  // Блокировка сеанса упорядочивает выдачу ключа и выход из этого сеанса.
  const { rowCount } = await client.query(`select 1 from sessions where account_id=$1 and token_hash=$2
    and expires_at>clock_timestamp() for update`, [session.user.id, session.tokenHash])
  if (!rowCount) throw expired()
}

export async function createAgentKey(pool: Pool, session: Identity, input: unknown): Promise<{ key: AgentKey, token: string }> {
  const { data } = creation.safeParse(input)
  if (!data) throw invalid()
  return inRegistry(pool, async client => {
    await lockOwner(client, session)
    const accountId = session.user.id
    const { rows: [state] } = await client.query<{ count: number }>(`select count(*)::int as count
      from agent_keys where account_id=$1 and revoked_at is null`, [accountId])
    if (state!.count >= 10) throw new HttpError(409, 'AGENT_KEY_LIMIT', 'Можно создать до 10 действующих ключей. Отзовите один из ключей.')
    const token = 'nai_' + privateToken()
    const { rows: [row] } = await client.query<AgentKeyRow>(`insert into agent_keys(account_id,name,access,token_hash,suffix)
      values ($1,$2,$3,$4,$5) returning ${keyColumns}`, [accountId, data.name, data.access, digest(token), token.slice(-4)])
    return { key: keyInfo(row!), token }
  })
}

export async function updateAgentKey(pool: Pool, session: Identity, input: unknown): Promise<{ ok: true }> {
  const { data } = edit.safeParse(input)
  if (!data) throw invalid()
  return inRegistry(pool, async client => {
    await lockOwner(client, session)
    const { rowCount } = 'revoke' in data
      ? await client.query('update agent_keys set revoked_at=now() where id=$1 and account_id=$2 and revoked_at is null',
          [data.id, session.user.id])
      : await client.query('update agent_keys set access=$3 where id=$1 and account_id=$2 and revoked_at is null',
          [data.id, session.user.id, data.access])
    if (!rowCount) throw new HttpError(404, 'NOT_FOUND', 'Ключ агента не найден.')
    return { ok: true }
  })
}

export async function revokeAccountAgentKeys(client: PoolClient, accountId: string) {
  await client.query('update agent_keys set revoked_at=now() where account_id=$1 and revoked_at is null', [accountId])
}

export async function identifyAgent(pool: Pool, event: H3Event, peer: Peer): Promise<{ user: Account, key: AgentKeyIdentity }> {
  const token = /^Bearer +(nai_[A-Za-z0-9_-]{43})$/i.exec(getHeader(event, 'authorization') ?? '')?.[1]
  if (token) {
    const { rows: [found] } = await pool.query<Account & { key_id: string, key_name: string, key_access: AgentAccess }>(`
      with identified as (
        select a.*, k.id as key_id, k.name as key_name, k.access as key_access
        ${activeKeys} and k.token_hash=$1
      ), touched as (
        update agent_keys k set last_used_at=now() from identified i where k.id=i.key_id and k.revoked_at is null
          and (k.last_used_at is null or k.last_used_at<=now()-interval '1 minute')
      ) select * from identified`, [digest(token)])
    if (found) {
      const { key_id, key_name, key_access, ...user } = found
      return { user, key: { id: key_id, name: key_name, access: key_access } }
    }
  }
  await countInvalidAgentAttempt(pool, event, peer)
  throw denied()
}

export async function revalidateAgent(pool: Pool, accountId: string, keyId: string): Promise<AgentKeyIdentity> {
  const { rows: [key] } = await pool.query<AgentKeyIdentity>(`select k.id, k.name, k.access
    ${activeKeys} and a.id=$1 and k.id=$2`, [accountId, keyId])
  if (!key) throw denied()
  return key
}
