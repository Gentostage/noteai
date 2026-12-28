import { randomBytes, randomUUID } from 'node:crypto'
import { lstat, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { escapeIdentifier, escapeLiteral, Pool } from 'pg'
import type { PoolClient } from 'pg'
import { db } from '../db'
import { HttpError } from '../http/errors'
import { accountFiles } from './model'
import type { Account, RegistryConfig } from './model'

const maintenanceDatabases = new Set(['postgres', 'template0', 'template1'])
const generatedPrefix = 'noteai_user_'

function configuredUrl(value: string, setting: string): URL {
  const url = URL.parse(value)
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) {
    throw new Error(`Проверьте адрес PostgreSQL в ${setting}.`)
  }
  // Источник адреса один. Иначе pg может взять хост и порт из параметров строки запроса.
  const host = url.searchParams.get('host')
  const port = url.searchParams.get('port')
  if ((host && host !== url.hostname.replace(/^\[|\]$/g, '')) || (port && port !== (url.port || '5432'))) {
    throw new Error(`Укажите хост и порт PostgreSQL в основном адресе ${setting}.`)
  }
  url.searchParams.delete('host')
  url.searchParams.delete('port')
  if (!url.port) url.port = '5432'
  return url
}

function databaseName(url: URL, setting: string): string {
  const name = decodeURI(url.pathname.slice(1))
  if (!name || /[/%]/.test(name) || name.includes('\0') || Buffer.byteLength(name) > 63
    || maintenanceDatabases.has(name) || name.startsWith(generatedPrefix)) {
    throw new Error(`Проверьте имя базы PostgreSQL в ${setting}.`)
  }
  return name
}

export function databaseLocations(config: RegistryConfig) {
  const primaryUrl = configuredUrl(config.databaseUrl, 'DATABASE_URL')
  const primaryName = databaseName(primaryUrl, 'DATABASE_URL')
  const registryUrl = config.accountsUrl
    ? configuredUrl(config.accountsUrl, 'NOTEAI_ACCOUNTS_URL')
    : new URL(primaryUrl.href)
  if (!config.accountsUrl) registryUrl.pathname += '_accounts'
  const registryName = databaseName(registryUrl, 'NOTEAI_ACCOUNTS_URL')
  if (registryName === primaryName || registryUrl.hostname !== primaryUrl.hostname
    || (registryUrl.port || '5432') !== (primaryUrl.port || '5432')) {
    throw new Error('Реестр должен находиться в отдельной базе на сервере DATABASE_URL.')
  }
  return { primaryName, primaryUrl, registryName, registryUrl }
}

export type DatabaseLocations = ReturnType<typeof databaseLocations>

export function openPool(url: string | URL, max = 1): Pool {
  const pool = new Pool({ connectionString: String(url), max, connectionTimeoutMillis: 5_000 })
  pool.on('error', () => {})
  return pool
}

function userRole(id: string): string {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)) {
    throw new HttpError(400, 'VALIDATION', 'Неверный ID аккаунта.')
  }
  return generatedPrefix + id.replaceAll('-', '')
}

export function newDatabaseCredentials() {
  const id = randomUUID()
  return { id, role: userRole(id), password: randomBytes(32).toString('base64url') }
}

function userDatabase(account: Account, primaryName: string) {
  const role = userRole(account.id)
  const database = account.admin ? primaryName : role
  if (account.database_name !== database || account.role_name !== role
    || !account.db_password || !/^[\da-z_-]{43}$/i.test(account.db_password)) {
    throw new HttpError(503, 'ACCOUNT_DATABASE', 'Реквизиты базы аккаунта недоступны.')
  }
  return { database, role, password: account.db_password }
}

const transportParameters = new Set(['ssl', 'sslmode', 'sslrootcert', 'sslnegotiation', 'uselibpqcompat'])

export function accountConnection(locations: DatabaseLocations, account: Account): string {
  const { database, role, password } = userDatabase(account, locations.primaryName)
  const url = new URL(locations.primaryUrl.href)
  for (const name of [...url.searchParams.keys()]) {
    if (!transportParameters.has(name)) url.searchParams.delete(name)
  }
  url.pathname = '/' + encodeURI(database)
  url.username = role
  url.password = password
  return url.href
}

export async function migrateDatabase(pool: Pool, config: RegistryConfig): Promise<void> {
  await migrate(db(pool), { migrationsFolder: config.migrationsDir || 'drizzle' })
}

async function restrictPublicConnect(client: PoolClient, database: string): Promise<void> {
  await client.query(`revoke connect on database ${escapeIdentifier(database)} from public`)
  const { rows: [acl] } = await client.query<{ restricted: boolean }>(`
    select not exists (
      select 1 from aclexplode(coalesce(datacl, acldefault('d', datdba)))
      where grantee = 0 and privilege_type = 'CONNECT'
    ) as restricted from pg_database where datname = $1`, [database])
  if (!acl?.restricted) throw new Error('Не удалось ограничить доступ к базе NoteAI.')
}

export async function ensureRegistryDatabase(client: PoolClient, locations: DatabaseLocations): Promise<void> {
  const { primaryName, registryName, registryUrl } = locations
  const registryRole = registryUrl.searchParams.get('user') || decodeURIComponent(registryUrl.username) || client.user
  const { rows: [existing] } = await client.query<{ owner: string }>(`
    select pg_get_userbyid(datdba) as owner from pg_database where datname = $1`, [registryName])
  if (existing && existing.owner !== registryRole && existing.owner !== client.user) {
    throw new Error('Подключение к реестру требует прав владельца базы.')
  }
  await restrictPublicConnect(client, primaryName)
  const database = escapeIdentifier(registryName)
  if (!existing) {
    const owner = registryRole ? `owner ${escapeIdentifier(registryRole)}` : ''
    await client.query(`create database ${database} ${owner} template template0 allow_connections false`)
  }
  await restrictPublicConnect(client, registryName)
  if (registryRole && registryRole !== client.user) {
    await client.query(`grant connect, create on database ${database} to ${escapeIdentifier(registryRole)}`)
  }
  await client.query(`alter database ${database} allow_connections true`)
}

export async function checkNewDatabaseName(client: PoolClient, role: string, database: string): Promise<void> {
  const { rows: [found] } = await client.query<{ occupied: boolean }>(`
    select exists (select 1 from pg_roles where rolname = $1)
      or exists (select 1 from pg_database where datname = $2) as occupied`, [role, database])
  if (found?.occupied) throw new Error('Не удалось выделить реквизиты новой базы.')
}

async function createRole(client: PoolClient, role: string, password: string): Promise<void> {
  await client.query(`create role ${escapeIdentifier(role)} login password ${escapeLiteral(password)}
    nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls`)
}

export async function provisionDatabase(client: PoolClient, locations: DatabaseLocations, account: Account): Promise<void> {
  const { database, role, password } = userDatabase(account, locations.primaryName)
  const name = escapeIdentifier(database)
  if (!account.admin) {
    await createRole(client, role, password)
    await client.query(`create database ${name} template template0 allow_connections false`)
    await restrictPublicConnect(client, database)
    await client.query(`grant connect, create, temporary on database ${name} to ${escapeIdentifier(role)}`)
    await client.query(`alter database ${name} allow_connections true`)
    return
  }

  // Роль и права исходной базы переключаются одной транзакцией. Повтор безопасен после сбоя процесса.
  await client.query('begin')
  try {
    await client.query("set local lock_timeout = '5s'")
    const { rowCount } = await client.query('select 1 from pg_roles where rolname = $1', [role])
    if (!rowCount) await createRole(client, role, password)
    const owner = escapeIdentifier(role)
    await client.query(`grant connect, create, temporary on database ${name} to ${owner}`)
    await client.query(`alter schema app owner to ${owner}; alter schema data owner to ${owner}; alter schema drizzle owner to ${owner}`)
    const { rows: tables } = await client.query<{ table_schema: string, table_name: string }>(`
      select table_schema, table_name from information_schema.tables
      where table_schema in ('app', 'data', 'drizzle') and table_type = 'BASE TABLE'`)
    for (const table of tables) {
      await client.query(`alter table ${escapeIdentifier(table.table_schema)}.${escapeIdentifier(table.table_name)} owner to ${owner}`)
    }
    const { rows: enums } = await client.query<{ schema_name: string, type_name: string }>(`
      select nspname as schema_name, typname as type_name from pg_type join pg_namespace on pg_namespace.oid = typnamespace
      where nspname in ('app', 'data', 'drizzle') and typtype = 'e'`)
    for (const item of enums) {
      await client.query(`alter type ${escapeIdentifier(item.schema_name)}.${escapeIdentifier(item.type_name)} owner to ${owner}`)
    }
    await client.query('commit')
  }
  catch (error) {
    await client.query('rollback')
    throw error
  }
}

export async function removeDatabase(client: PoolClient, locations: DatabaseLocations, account: Account): Promise<void> {
  if (account.admin) throw new HttpError(403, 'FORBIDDEN', 'Аккаунт администратора удалить нельзя.')
  const { database, role } = userDatabase(account, locations.primaryName)
  await client.query(`drop database if exists ${escapeIdentifier(database)} with (force)`)
  await client.query(`drop role if exists ${escapeIdentifier(role)}`)
}

export async function removeAccountFiles(config: RegistryConfig, account: Account): Promise<void> {
  if (account.admin) throw new HttpError(403, 'FORBIDDEN', 'Каталог администратора удалить нельзя.')
  const directory = accountFiles(config, account)
  const stat = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  const parent = await stat(dirname(directory))
  if (!parent) return
  if (!parent.isDirectory()) throw new Error('Не удалось подтвердить каталог удаляемого аккаунта.')
  const info = await stat(directory)
  if (!info) return
  if (!info.isDirectory()) throw new Error('Не удалось подтвердить каталог удаляемого аккаунта.')
  await rm(directory, { recursive: true, force: true })
}
