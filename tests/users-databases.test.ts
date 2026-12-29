import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createApp, eventHandler, toWebHandler } from 'h3'
import { Pool } from 'pg'
import { expect, test, vi } from 'vitest'
import { migrateDatabase } from '../server/accounts/databases'
import { accountFiles, type Account } from '../server/accounts/model'
import { openRegistry } from '../server/accounts/registry'
import { login, setPassword } from '../server/auth'
import { applyPlan, changeEntries } from '../server/engine'
import { saveFile } from '../server/files'
import { localFiles } from '../server/files/storage'
import { client, cookie, testSession, withHttp } from './users-http'
import { withAccountDatabases, withAccounts } from './users-fixture'

// При параллельной работе DROP DATABASE может ждать контрольной точки PostgreSQL дольше обычного предела теста.
vi.setConfig({ testTimeout: 45_000 })

const newUser = (name: string) => ({
  name, sharedKey: false, monthlyLimit: null, quotaMb: 500, inviteHash: `приглашение:${name}`,
})

async function usingPool<T>(url: string, run: (pool: Pool) => Promise<T>): Promise<T> {
  const pool = new Pool({ connectionString: url, max: 1 })
  try { return await run(pool) }
  finally { await pool.end() }
}

function databaseUrl(url: string, database: string) {
  const target = new URL(url)
  target.pathname = '/' + database
  return target.href
}

async function databaseResources(pool: Pool, account: Pick<Account, 'role_name' | 'database_name'>) {
  const { rows: [result] } = await pool.query(`
    select exists(select 1 from pg_database where datname = $1) as database,
      exists(select 1 from pg_roles where rolname = $2) as role`, [account.database_name, account.role_name])
  return result
}

test('предварительно мигрированная пустая база ждёт первого пароля, роли изолированы', async () => {
  await withAccountDatabases(async (config) => {
    await usingPool(config.databaseUrl, pool => migrateDatabase(pool, config))
    const registry = await openRegistry(config)
    try {
      expect((await registry.pool.query('select 1 from public.accounts')).rowCount).toBe(0)
      const administrator = await registry.setAdminPassword('тестовый-хеш-администратора')
      const guest = await registry.create(newUser('Гость'))
      expect(administrator).toMatchObject({ admin: true, quota_mb: null, shared_key: true, status: 'ready' })
      expect(guest).toMatchObject({ status: 'ready', password_hash: null, quota_mb: 500 })
      expect(Number(guest.empty_bytes)).toBeGreaterThan(0)
      await expect(registry.create(newUser('гость'))).rejects.toMatchObject({ status: 409 })

      const registryName = administrator.database_name + '_accounts'
      for (const [account, other] of [[guest, administrator], [administrator, guest]] as const) {
        const connection = registry.connection(account)
        await usingPool(connection, async (pool) => {
          const { rows: [role] } = await pool.query(`
            select rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication
            from pg_roles where rolname = current_user`)
          expect(role).toEqual({
            rolname: account.role_name, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false,
          })
          expect((await pool.query('select 1 from app.catalog_state')).rowCount).toBe(1)
          expect((await pool.query('select 1 from app.entries')).rowCount).toBe(0)
        })
        for (const forbidden of [other.database_name, registryName]) {
          await usingPool(databaseUrl(connection, forbidden), async (pool) => {
            await expect(pool.query('select 1')).rejects.toMatchObject({ code: '42501' })
          })
        }
      }
    }
    finally { await registry.close() }
  })
})

// Сравниваем байты всех строк прежней версии, в том числе системных,
// без потери точности numeric и времени или выдачи содержимого при ошибке.
async function contents(pool: Pool) {
  const { rows } = await pool.query<{ name: string }>(`select format('%I.%I', schemaname, tablename) as name
    from pg_tables where schemaname in ('app','data','drizzle') order by 1`)
  const hash = createHash('sha256')
  for (const { name } of rows) {
    hash.update(name)
    const result = await pool.query<{ data: Buffer }>(`select record_send(t.*) as data from ${name} t order by 1`)
    for (const row of result.rows) hash.update(row.data)
  }
  return hash.digest('hex')
}

test('обновление дважды сохраняет все прежние строки, пароль и вложение побайтно', async () => {
  await withAccountDatabases(async config => {
    const password = randomUUID()
    const bytes = Buffer.from('Прежняя версия файла')
    const old = await usingPool(config.databaseUrl, async pool => {
      await migrateDatabase(pool, config)
      // Подготавливаем данные через действовавшие до реестра обработчики.
      await setPassword(pool, password)
      const app = createApp()
      app.use(eventHandler(event => login(pool, event, { password })))
      const response = await toWebHandler(app)(new Request('http://localhost/api/auth/login',
        { method: 'POST', headers: { 'X-NoteAI': '1' } }))
      const session = cookie(response)
      const context = () => ({ pool, source: 'Тест', clientId: randomUUID(), timeZone: config.timeZone })
      const { refs } = await applyPlan([
        { op: 'createSection', name: 'Пробный', ref: 's' },
        { op: 'createCollection', name: 'Список', sectionId: '$s', ref: 'a' },
        { op: 'addField', name: 'Текст', collectionId: '$a', type: 'text', ref: 't' },
        { op: 'createRecord', collectionId: '$a', values: { $t: 'Содержимое' }, ref: 'r' },
        { op: 'createCollection', name: 'Замеры', sectionId: '$s', ref: 'b' },
        { op: 'addField', name: 'Связь', collectionId: '$b', type: 'link', targetCollectionId: '$a', ref: 'link' },
        { op: 'addField', name: 'Число', collectionId: '$b', type: 'decimal', ref: 'n' },
        { op: 'createRecord', collectionId: '$b', values: { $link: '$r', $n: '103.456' } },
      ], context())
      const file = await saveFile(pool, localFiles(config.filesDir), randomUUID(), 'проба.txt',
        Readable.from([bytes]), new AbortController().signal)
      await changeEntries([
        { op: 'create', title: 'Проверка', area: 'notes', body: '![[' + file.name + ']]' },
        { op: 'create', title: 'Время', startAt: '2021-08-01T10:00Z' },
      ], context())
      return { file, session, collection: refs.a!, hash: await contents(pool) }
    })
    let originalId
    for (let run = 0; run < 2; run++) {
      const registry = await openRegistry(config)
      try {
        const { rows: [user] } = await registry.pool.query<Account>('select * from public.accounts where admin')
        expect(user).toMatchObject({ database_name: new URL(config.databaseUrl).pathname.slice(1), status: 'ready' })
        expect(Number(user!.empty_bytes)).toBeGreaterThan(0)
        originalId ??= user!.id
        expect(user!.id).toBe(originalId)
        const directory = accountFiles(config, user!)
        expect(directory).toBe(config.filesDir)
        expect(await readFile(localFiles(directory).path(old.file.id))).toEqual(bytes)
        await usingPool(registry.connection(user!), async pool => {
          expect(await contents(pool)).toBe(old.hash)
          if (run === 1) {
            await applyPlan([{ op: 'addField', collectionId: old.collection, name: 'Дополнение', type: 'text' }],
              { pool, clientId: randomUUID(), source: 'Тест' })
          }
        })
        if (run === 1) {
          await withHttp(registry, async address => {
            const previous = await client(address, old.session)('GET /auth/session')
            expect(previous.status).toBe(401)
            expect((await previous.json()).error.code).toBe('SESSION_EXPIRED')
            expect((await client(address)('POST /auth/login', { name: config.adminName, password })).status).toBe(200)
          })
        }
      }
      finally { await registry.close() }
    }
  })
})

test('при перезапуске завершаются прерванные создание и удаление, файлы соседей сохраняются', async () => {
  await withAccountDatabases(async (config) => {
    const initial = await openRegistry(config)
    let creating: Account
    let deleting: Account
    let survivor: Account
    try {
      const admin = await initial.setAdminPassword('тестовый-хеш-администратора')
      creating = await initial.create(newUser('Прерванное создание'))
      deleting = await initial.create(newUser('Прерванное удаление'))
      survivor = await initial.create(newUser('Другой пользователь'))
      await expect(initial.delete(admin)).rejects.toMatchObject({ status: 403 })
      for (const account of [admin, deleting, survivor]) {
        const directory = accountFiles(config, account)
        await mkdir(join(directory, '.restore'), { recursive: true })
        await writeFile(join(directory, '.restore', 'archive.zip'), 'проверка')
      }
      await initial.pool.query("update public.accounts set status = 'creating' where id = $1", [creating.id])
      // Прерываем удаление после DROP DATABASE и DROP ROLE, до удаления файлов.
      const directory = accountFiles(config, deleting)
      await rename(directory, directory + '-copy')
      await writeFile(directory, 'Несовместимый тип файла')
      await expect(initial.delete(deleting)).rejects.toMatchObject({ status: 503 })
      expect(await databaseResources(initial.pool, deleting)).toEqual({ database: false, role: false })
      expect((await initial.pool.query('select status from accounts where id=$1', [deleting.id])).rows[0].status).toBe('deleting')
      await rename(directory, directory + '-file')
      await rename(directory + '-copy', directory)
    }
    finally { await initial.close() }
    const restarted = await openRegistry(config)
    try {
      expect((await restarted.pool.query('select name from public.accounts order by admin desc')).rows)
        .toEqual([{ name: 'admin' }, { name: survivor.name }])
      for (const account of [creating, deleting]) {
        expect(await databaseResources(restarted.pool, account)).toEqual({ database: false, role: false })
      }
      await expect(readFile(join(accountFiles(config, deleting), '.restore', 'archive.zip')))
        .rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(join(config.filesDir, '.restore', 'archive.zip'), 'utf8')).toBe('проверка')
      expect(await readFile(join(accountFiles(config, survivor), '.restore', 'archive.zip'), 'utf8')).toBe('проверка')
      await restarted.delete(survivor)
      expect(await databaseResources(restarted.pool, survivor)).toEqual({ database: false, role: false })
    }
    finally { await restarted.close() }
  })
})

test('ошибка миграции изолирована, перезапуск повторяет её для пострадавшей базы', async () => {
  await withAccountDatabases(async (config) => {
    const initial = await openRegistry(config)
    let bad: Account
    let good: Account
    try {
      await initial.setAdminPassword('тестовый-хеш-администратора')
      bad = await initial.create(newUser('Ошибка миграции'))
      good = await initial.create(newUser('Успех миграции'))
      await usingPool(initial.connection(bad), async (pool) => {
        await pool.query('create table data.test_block_migration (id int)')
      })
    }
    finally { await initial.close() }
    const migrationsDir = join(config.filesDir, 'migrations')
    await cp('drizzle', migrationsDir, { recursive: true })
    const journalFile = join(migrationsDir, 'meta', '_journal.json')
    const journal = JSON.parse(await readFile(journalFile, 'utf8'))
    const last = journal.entries.at(-1)
    const tag = '0099_test_accounts'
    journal.entries.push({ idx: last.idx + 1, version: last.version, when: last.when + 1, tag, breakpoints: true })
    await writeFile(journalFile, JSON.stringify(journal))
    await writeFile(join(migrationsDir, tag + '.sql'), `
      do $$ begin
        if to_regclass('data.test_block_migration') is not null then
          raise exception 'Тестовый отказ';
        end if;
      end $$;
      create table app.test_migration (id int);
    `)
    const withMigration = { ...config, migrationsDir }
    const failed = await openRegistry(withMigration)
    try {
      const { rows } = await failed.pool.query('select status from public.accounts where id = any($1) order by status', [[bad.id, good.id]])
      expect(rows).toEqual([{ status: 'failed' }, { status: 'ready' }])
      const admin = (await failed.pool.query<Account>('select * from accounts where admin')).rows[0]!
      await withHttp(failed, async address => {
        const users = await client(address, await testSession(failed, admin))('GET /users')
        expect((await users.json()).items).toContainEqual(expect.objectContaining({ id: bad.id, migrationFailed: true }))
        const result = await client(address, await testSession(failed, bad))('GET /catalog')
        expect(result.status).toBe(503)
        expect((await result.json()).error.code).toBe('MIGRATION')
        expect((await client(address, await testSession(failed, good))('GET /catalog')).status).toBe(200)
      })
      await usingPool(failed.connection(good), async (pool) => {
        expect((await pool.query("select to_regclass('app.test_migration') as result")).rows)
          .toEqual([{ result: 'app.test_migration' }])
      })
      await usingPool(failed.connection(bad), async (pool) => { await pool.query('drop table data.test_block_migration') })
    }
    finally { await failed.close() }
    const recovered = await openRegistry(withMigration)
    try {
      expect((await recovered.pool.query('select 1 from public.accounts where status <> $1', ['ready'])).rowCount).toBe(0)
    }
    finally { await recovered.close() }
  })
})

test('сбой создания откатывает реестр и физические ресурсы', async () => {
  await withAccounts(async (registry) => {
    await registry.setAdminPassword('тестовый-хеш-администратора')
    await registry.pool.query(`
      create table public.test_allocated(database_name text, role_name text);
      create function public.test_save_allocated() returns trigger language plpgsql as $$
      begin
        insert into public.test_allocated values (new.database_name, new.role_name);
        return new;
      end $$;
      create trigger test_save_allocated after insert on public.accounts
        for each row execute function public.test_save_allocated();
    `)
    registry.config.migrationsDir = join(registry.config.filesDir, 'нет-каталога-миграций')
    await expect(registry.create(newUser('Ошибка создания'))).rejects.toMatchObject({ status: 503 })
    const { rows: [allocated] } = await registry.pool.query('select * from public.test_allocated')
    expect(await databaseResources(registry.pool, allocated!)).toEqual({ database: false, role: false })
    expect((await registry.pool.query('select 1 from public.accounts where not admin')).rowCount).toBe(0)
  })
})
