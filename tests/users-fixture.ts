import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, Pool } from 'pg'
import type { RegistryConfig } from '../server/accounts/model'
import { openRegistry, type Registry } from '../server/accounts/registry'
import { temporaryDatabase } from './temp-db'

// Изолированная пара баз и каталог на каждый тест. Чужие объекты в кластере
// не перечисляем и не удаляем даже при падении одного из параллельных тестов.
export async function withAccountDatabases<T>(fn: (config: RegistryConfig) => Promise<T>) {
  const instance = temporaryDatabase()
  const url = new URL(instance.pool.options.connectionString!)
  const primary = url.pathname.slice(1)
  if (!/^noteai_test_[0-9a-f]{32}$/.test(primary)) throw new Error('Нужна временная база.')
  const name = primary + '_accounts'
  const root = await mkdtemp(join(tmpdir(), 'noteai-users-test-'))
  const filesDir = join(root, 'files')
  const config: RegistryConfig = {
    databaseUrl: url.href, filesDir, adminName: 'admin', timeZone: 'Europe/Moscow',
  }
  url.pathname = '/postgres'
  const server = new Pool({ connectionString: url.href, max: 1 })
  try {
    await mkdir(filesDir)
    await instance.create()
    return await fn(config)
  }
  finally {
    try {
      const known = await server.query('select datallowconn from pg_database where datname = $1', [name])
      const roles: string[] = []
      if (known.rows[0]?.datallowconn) {
        url.pathname = '/' + name
        // Client.end дожидается закрытия сокета. У Pool.end он ещё может
        // закрываться, когда PostgreSQL получает DROP DATABASE.
        const users = new Client({ connectionString: url.href })
        await users.connect()
        try {
          if ((await users.query("select to_regclass('public.accounts') is not null as created")).rows[0].created) {
            for (const row of (await users.query('select id, admin, database_name, role_name from public.accounts')).rows) {
              const role = 'noteai_user_' + row.id.replaceAll('-', '')
              if (!/^noteai_user_[0-9a-f]{32}$/.test(role) || role !== row.role_name) continue
              if (!row.admin && row.database_name === role) await server.query(`drop database if exists "${role}"`)
              roles.push(role)
            }
          }
        }
        finally { await users.end() }
      }
      if (known.rowCount) await server.query(`drop database "${name}"`)
      await instance.close()
      for (const role of roles) await server.query(`drop role if exists "${role}"`)
    }
    finally {
      await server.end()
      await rm(root, { recursive: true, force: true })
    }
  }
}

export function withAccounts<T>(fn: (registry: Registry) => Promise<T>, timeZone?: string) {
  return withAccountDatabases(async config => {
    if (timeZone) config.timeZone = timeZone
    const registry = await openRegistry(config)
    try { return await fn(registry) }
    finally { await registry.close() }
  })
}
