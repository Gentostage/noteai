import type { Pool, PoolClient } from 'pg'
import { HttpError } from '../http/errors'
import { logFailure } from '../log'
import { revokeAccountAgentKeys } from './agent-keys'
import { inRegistry } from './auth'
import {
  accountConnection, checkNewDatabaseName, databaseLocations, ensureRegistryDatabase, migrateDatabase,
  newDatabaseCredentials, openPool, provisionDatabase, removeAccountFiles, removeDatabase,
} from './databases'
import type { Account, RegistryConfig } from './model'
import { databaseBytes } from './quota'

type CreateAccount = {
  name: string
  sharedKey: boolean
  monthlyLimit: string | null
  quotaMb: number
  inviteHash: string
}

export type Registry = {
  pool: Pool
  config: RegistryConfig
  create: (input: CreateAccount) => Promise<Account>
  delete: (account: Account) => Promise<void>
  setAdminPassword: (hash: string) => Promise<Account>
  connection: (account: Account) => string
  close: () => Promise<void>
}

const registrySchema = `
create table if not exists public.accounts (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  admin boolean not null default false,
  enabled boolean not null default true,
  password_hash text,
  invite_hash text,
  invite_expires_at timestamptz,
  database_name text not null unique,
  role_name text not null unique,
  db_password text not null,
  time_zone text not null,
  quota_mb integer check (quota_mb > 0),
  empty_bytes bigint not null default 0 check (empty_bytes >= 0),
  shared_key boolean not null default false,
  monthly_limit numeric check (monthly_limit >= 0),
  key_cipher text,
  key_suffix text,
  status text not null default 'creating' check (status in ('creating', 'ready', 'deleting', 'failed')),
  created_at timestamptz not null default now()
);
create unique index if not exists account_name_unique on public.accounts(lower(name));
create unique index if not exists account_admin_unique on public.accounts(admin) where admin;
create table if not exists public.sessions (
  token_hash text primary key,
  account_id uuid not null references public.accounts(id) on delete cascade,
  expires_at timestamptz not null
);
create index if not exists account_sessions on public.sessions(account_id);
create table if not exists public.agent_keys (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  name text not null,
  access text not null check (access in ('read', 'write')),
  token_hash text not null unique,
  suffix text not null check (length(suffix) = 4),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists account_agent_keys on public.agent_keys(account_id);
create table if not exists public.push_vapid (
  singleton boolean primary key default true check (singleton),
  public_key text not null,
  private_cipher text not null
);
-- Сеанс определяет владельца. Отзыв убирает и устройство, и его квитанции.
create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  session_hash text unique not null references public.sessions(token_hash) on delete cascade,
  endpoint text unique not null,
  p256dh text not null,
  auth text not null,
  subject text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz
);
create table if not exists public.push_deliveries (
  subscription_id uuid not null references public.push_subscriptions(id) on delete cascade,
  topic text not null,
  due_at timestamptz not null,
  attempts integer not null,
  retry_at timestamptz,
  primary key (subscription_id, topic)
);
create index if not exists push_delivery_expiry on public.push_deliveries(due_at);
create table if not exists public.login_attempts (
  bucket text primary key,
  attempts integer not null default 0,
  window_start timestamptz not null default now()
);
create table if not exists public.spend (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  started_at timestamptz not null default now(),
  cost numeric,
  shared boolean not null default false
);
create index if not exists account_spend on public.spend(account_id, started_at);
`

function registryUnavailable(message: string): HttpError {
  return new HttpError(503, 'ACCOUNT_DATABASE', message)
}

export async function openRegistry(config: RegistryConfig, { recoverFiles = true } = {}): Promise<Registry> {
  const locations = databaseLocations(config)
  const admin = openPool(locations.primaryUrl, 2)
  const pool = openPool(locations.registryUrl, 4)
  const connection = (account: Account) => accountConnection(locations, account)

  async function lifecycle<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await admin.connect()
    try {
      await client.query('select pg_advisory_lock(hashtextextended($1, 0))', [`noteai:accounts:${locations.registryName}`])
      return await run(client)
    }
    finally {
      // Соединение закрывается вместе с его блокировкой даже после ошибки PostgreSQL.
      client.release(true)
    }
  }

  async function getAdmin(): Promise<Account | undefined> {
    const { rows: [account] } = await pool.query<Account>('select * from public.accounts where admin')
    return account
  }

  async function migrateAccount(account: Account): Promise<'ready' | 'failed'> {
    try {
      const target = openPool(connection(account))
      try { await migrateDatabase(target, config) }
      finally { await target.end() }
      return 'ready'
    }
    catch (error) {
      logFailure('миграция базы аккаунта', error)
      return 'failed'
    }
  }

  async function changeStatus(account: Account, status: 'ready' | 'failed', emptyBytes?: number): Promise<Account> {
    const { rows: [result] } = await pool.query<Account>(`
      update public.accounts set status = $2, empty_bytes = coalesce($3, empty_bytes)
      where id = $1 and status = $4 and (status <> 'creating' or enabled) returning *`,
    [account.id, status, emptyBytes ?? null, account.status])
    if (!result) throw registryUnavailable('Аккаунт отсутствует в реестре.')
    return result
  }

  async function activateAdmin(client: PoolClient, account: Account): Promise<Account> {
    await provisionDatabase(client, locations, account)
    return await changeStatus(account, await migrateAccount(account))
  }

  async function enrollAdmin(client: PoolClient, hash: string | null, emptyBytes: number): Promise<Account> {
    const { id, role, password } = newDatabaseCredentials()
    await checkNewDatabaseName(client, role, '')
    const { rows: [account] } = await pool.query<Account>(`
      insert into public.accounts
        (id, name, admin, password_hash, database_name, role_name, db_password, time_zone, empty_bytes, shared_key)
      values ($1, $2, true, $3, $4, $5, $6, $7, $8, true) returning *`,
    [id, config.adminName, hash, locations.primaryName, role, password, config.timeZone, emptyBytes])
    return await activateAdmin(client, account!)
  }

  async function recoverRemoval(client: PoolClient, account: Account): Promise<void> {
    if (account.status === 'creating') {
      const { rowCount } = await pool.query(`
        update public.accounts set enabled = false where id = $1 and status = 'creating'`, [account.id])
      if (!rowCount) return
    }
    await removeDatabase(client, locations, account)
    if (account.status === 'deleting') await removeAccountFiles(config, account)
    await pool.query('delete from public.accounts where id = $1 and status = $2', [account.id, account.status])
  }

  async function allocate(client: PoolClient, input?: CreateAccount): Promise<Account> {
    const { id, role, password } = newDatabaseCredentials()
    await checkNewDatabaseName(client, role, role)
    // Уборку можно повторить с момента, предшествующего первому CREATE ROLE.
    const { rows } = await pool.query<Account>(`
      insert into public.accounts (id, name, invite_hash, invite_expires_at, database_name, role_name,
        db_password, time_zone, quota_mb, shared_key, monthly_limit)
      values ($1, $2, $3, case when $3::text is not null then now() + interval '7 days' end,
              $4, $4, $5, $6, $7, $8, $9) returning *`,
    [id, input?.name ?? id, input?.inviteHash, role, password, config.timeZone, input?.quotaMb,
      input?.sharedKey ?? false, input?.monthlyLimit])
    return rows[0]!
  }

  async function prepareDatabase(client: PoolClient, account: Account) {
    await provisionDatabase(client, locations, account)
    const target = openPool(connection(account))
    try {
      await migrateDatabase(target, config)
      return await databaseBytes(target)
    }
    finally { await target.end() }
  }

  async function initialize(client: PoolClient): Promise<void> {
    await ensureRegistryDatabase(client, locations)
    await pool.query(registrySchema)
    const adminAccount = await getAdmin()
    if (adminAccount && adminAccount.database_name !== locations.primaryName) {
      throw registryUnavailable('Этот реестр уже относится к другой базе администратора. Проверьте NOTEAI_ACCOUNTS_URL.')
    }
    if (!adminAccount) {
      try {
        await migrateDatabase(admin, config)
      }
      catch {
        throw registryUnavailable('Не удалось применить миграции исходной базы NoteAI. Проверьте подключение и каталог миграций.')
      }
      const { rows: [legacy] } = await admin.query<{ password_hash: string | null, has_data: boolean }>(`
        select (select password_hash from app.credentials where id = 1) as password_hash,
          exists (select 1 from app.sections where builtin is null)
          or exists (select 1 from app.entries)
          or exists (select 1 from app.chats)
          or exists (select 1 from app.files)
          or exists (select 1 from app.notes) as has_data`)
      if (legacy?.password_hash || legacy?.has_data) {
        // Только при переходе со старой версии. Измеряем чистую схему без
        // копирования или изменения содержимого прежней базы.
        const probe = await allocate(client)
        let emptyBytes
        try { emptyBytes = await prepareDatabase(client, probe) }
        finally { await recoverRemoval(client, probe) }
        await enrollAdmin(client, legacy.password_hash, emptyBytes)
      }
    }
    else if (adminAccount.status === 'creating') {
      await activateAdmin(client, adminAccount)
    }
    else {
      await changeStatus(adminAccount, await migrateAccount(adminAccount))
    }

    const { rows: accounts } = await pool.query<Account>('select * from public.accounts where not admin order by created_at')
    for (const account of accounts) {
      // Контейнер команд может не видеть том файлов. Удаление завершит сервер,
      // который обслуживает этот каталог.
      if (account.status === 'deleting' && !recoverFiles) continue
      if (account.status === 'creating' || account.status === 'deleting') {
        try { await recoverRemoval(client, account) }
        catch { /* Состояние операции сохраняется, при следующем запуске её можно повторить. */ }
      }
      else {
        await changeStatus(account, await migrateAccount(account))
      }
    }
  }

  async function create(input: CreateAccount): Promise<Account> {
    try {
      return await lifecycle(async (client) => {
        const administrator = await getAdmin()
        if (!administrator || administrator.status === 'creating') {
          throw registryUnavailable('Сначала завершите настройку администратора.')
        }
        const account = await allocate(client, input)
        try {
          return await changeStatus(account, 'ready', await prepareDatabase(client, account))
        }
        catch (error) {
          const { rows: [saved] } = await pool.query<Account>('select * from public.accounts where id = $1', [account.id])
          if (saved?.status === 'ready') return saved
          if (saved?.status === 'creating') await recoverRemoval(client, saved)
          throw error
        }
      })
    }
    catch (error) {
      if (error instanceof HttpError) throw error
      const { code, constraint } = error as { code?: string, constraint?: string }
      if (code === '23505' && constraint === 'account_name_unique') {
        throw new HttpError(409, 'CONFLICT', 'Пользователь с таким именем уже существует.')
      }
      throw registryUnavailable('Не удалось создать базу пользователя. Проверьте права PostgreSQL и миграции.')
    }
  }

  async function deleteAccount(account: Account): Promise<void> {
    try {
      await lifecycle(async (client) => {
        if (account.admin) throw new HttpError(403, 'FORBIDDEN', 'Аккаунт администратора удалить нельзя.')
        const { rows: [target] } = await pool.query<Account>(`
          update public.accounts set status = 'deleting', enabled = false
          where id = $1 and not admin and status <> 'creating' returning *`, [account.id])
        if (target) await recoverRemoval(client, target)
      })
    }
    catch (error) {
      if (error instanceof HttpError) throw error
      throw registryUnavailable('Не удалось закончить удаление аккаунта. Повторите операцию после запуска NoteAI.')
    }
  }

  async function setAdminPassword(hash: string): Promise<Account> {
    try {
      return await lifecycle(async (client) => {
        const administrator = await getAdmin()
        if (!administrator) return await enrollAdmin(client, hash, await databaseBytes(admin))
        return await inRegistry(pool, async registryClient => {
          // После блокировки аккаунта отзыв видит ключи и сеансы, созданные до её получения.
          const { rows: [result] } = await registryClient.query<Account>(`
            update public.accounts set password_hash=$1 where admin returning *`, [hash])
          await registryClient.query('delete from public.sessions where account_id=$1', [result!.id])
          await revokeAccountAgentKeys(registryClient, result!.id)
          return result!
        })
      })
    }
    catch {
      throw registryUnavailable('Не удалось установить пароль администратора. Проверьте подключение и права PostgreSQL.')
    }
  }

  async function close(): Promise<void> {
    await Promise.all([pool.end(), admin.end()])
  }

  try {
    await lifecycle(initialize)
  }
  catch (error) {
    await close()
    if (error instanceof HttpError) throw error
    throw registryUnavailable('Не удалось открыть реестр пользователей. Проверьте подключение и права PostgreSQL.')
  }
  return { pool, config, create, delete: deleteAccount, setAdminPassword, connection, close }
}
