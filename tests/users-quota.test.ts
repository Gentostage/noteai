import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import type { Pool } from 'pg'
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { bindStorage, checkWriteQuota, databaseBytes, purgeFiles, storageUsage } from '../server/accounts/quota'
import { db } from '../server/db'
import { chats, entries, messageFiles, messages, restorations } from '../server/db/schema'
import { changeEntries, undoGroup } from '../server/engine'
import { prepareExport } from '../server/export'
import { fileInfo, saveFile } from '../server/files'
import { backupDirectory, filesDirectory, filesFor } from '../server/files/storage'
import { replaceArchive } from '../server/restore'
import { availableBackups } from '../server/restore/backups'
import { inspectArchive } from '../server/restore/preview'
import { useTestDatabase } from './database'
import { context, settings, signal } from './restore-fixture'

const pool = useTestDatabase()
const other = useTestDatabase()
const registry = useTestDatabase()
const account = randomUUID()
const source = randomUUID()
const mib = 1024 * 1024
let directory: string

beforeAll(async () => {
  await registry.query('create table public.accounts (id uuid primary key, empty_bytes bigint not null, quota_mb integer)')
})

async function bind(target: Pool, id: string, quota: number | null) {
  await registry.query(`insert into public.accounts values ($1,$2,$3)
    on conflict (id) do update set empty_bytes = excluded.empty_bytes, quota_mb = excluded.quota_mb`,
  [id, await databaseBytes(target), quota])
  bindStorage(target, join(directory, id), registry, id)
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'noteai-quota-test-'))
  await pool.query('truncate app.entries, app.chats, app.files, app.change_groups, app.restorations cascade')
  await Promise.all([bind(pool, account, 1), bind(other, source, null)])
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

function upload(target: Pool, name: string, data: Buffer, clientId = randomUUID()) {
  return saveFile(target, filesFor(target), clientId, name, Readable.from([data]), signal(), false, data.length)
}

async function copy(target: Pool, id: string, size: number) {
  const folder = backupDirectory(target)
  await mkdir(folder, { recursive: true })
  const path = join(folder, id + '.zip')
  await writeFile(path, '')
  await truncate(path, size)
  return path
}

it('резервирует место до начала потока, освобождает его при завершении и оставляет 50 МиБ для записей', async () => {
  expect(await storageUsage(pool)).toBe(0)
  const data = Buffer.alloc(576 * 1024, 97)
  const started = Promise.withResolvers<undefined>()
  const continuation = Promise.withResolvers<undefined>()
  async function* chunks() {
    started.resolve(undefined)
    yield data.subarray(0, 256)
    await continuation.promise
    yield data.subarray(256)
  }
  const first = saveFile(pool, filesFor(pool), randomUUID(), 'Поток.bin', chunks(), signal())
  try {
    await Promise.race([started.promise, first])
    await expect(upload(pool, 'Одновременно.bin', Buffer.alloc(512 * 1024))).rejects.toMatchObject({ status: 507, code: 'QUOTA' })
    await expect(purgeFiles(pool)).rejects.toMatchObject({ code: 'BUSY' })
  }
  finally {
    continuation.resolve(undefined)
    await first
  }

  const clientId = randomUUID()
  const second = await upload(pool, 'Следующий.bin', Buffer.alloc(16), clientId)
  const path = await copy(pool, randomUUID(), mib)
  expect(await storageUsage(pool)).toBeGreaterThanOrEqual(mib + data.length + second.size)
  await expect(upload(pool, 'Сверх квоты.bin', Buffer.alloc(1))).rejects.toMatchObject({ status: 507, code: 'QUOTA' })
  await expect(upload(pool, 'Повтор.bin', Buffer.alloc(16), clientId)).resolves.toEqual(second)
  await expect(checkWriteQuota(pool)).resolves.toBeUndefined()
  await truncate(path, 51 * mib)
  await expect(checkWriteQuota(pool)).rejects.toMatchObject({ status: 507, code: 'QUOTA' })
  await expect(checkWriteQuota(other)).resolves.toBeUndefined()
  await purgeFiles(pool)
})

it('сохраняет вложения записей, сообщений и недавней отмены, удаляет файлы старых правок', async () => {
  const [live, photo, recent, old, orphan] = await Promise.all(
    ['Запись', 'Фото', 'Свежая правка', 'Старая правка', 'Сирота'].map(name => upload(pool, name, Buffer.from(name))),
  )
  await db(pool).insert(entries).values({ area: 'notes', title: 'Источники',
    body: `![[${live!.name.toUpperCase()}]]\n\n\`![[${orphan!.name}]]\`` })
  const [chat] = await db(pool).insert(chats).values({ title: 'Переписка' }).returning({ id: chats.id })
  const [message] = await db(pool).insert(messages).values({
    chatId: chat!.id, role: 'user', text: 'Пример', status: 'done', clientId: randomUUID(),
  }).returning({ id: messages.id })
  await db(pool).insert(messageFiles).values({ messageId: message!.id, fileId: photo!.id, position: 0 })

  async function detach(name: string) {
    const creation = await changeEntries([{ op: 'create', area: 'notes', ref: 'note', title: 'Правка', body: `![[${name}]]` }], context(pool))
    const update = await changeEntries([{ op: 'update', id: creation.refs.note, expectedVersion: 1, body: 'Текст' }], context(pool))
    return { creation, update }
  }

  const detached = await detach(recent!.name)
  const expired = await detach(old!.name)
  await pool.query("update app.change_groups set created_at = now() - interval '31 days' where id = any($1::uuid[])",
    [[expired.creation.groupId, expired.update.groupId]])
  await purgeFiles(pool)
  expect((await readdir(filesDirectory(pool))).sort()).toEqual([live!.id, photo!.id, recent!.id].sort())
  expect(await fileInfo(db(pool), old!.id)).toBeUndefined()
  expect(await fileInfo(db(pool), orphan!.id)).toBeUndefined()
  await expect(undoGroup(detached.update.groupId, context(pool))).resolves.toBeDefined()
  expect(await filesFor(pool).readBytes(recent!.id, recent!.size)).toEqual(Buffer.from('Свежая правка'))
})

it('учитывает размер восстановленной базы и очищает копии только своего аккаунта', async () => {
  await db(other).insert(entries).values(Array.from({ length: 3 }, (_, i) => ({
    area: 'notes' as const, title: `Входящая заметка ${i + 1}`, body: randomBytes(72_000).toString('base64'),
  })))
  const file = await upload(other, 'Входящее вложение.bin', Buffer.from('Данные архива'))
  expect(await fileInfo(db(pool), file.id)).toBeUndefined()
  expect(await filesFor(pool).available(file.id, file.size)).toBe(false)

  const snapshot = await prepareExport(settings(other), signal())
  const bytes = await buffer(snapshot.stream).finally(snapshot.dispose)
  const archive = await inspectArchive(Readable.from([bytes]), signal(), pool)
  try {
    const id = randomUUID()
    const ownCopy = await copy(pool, id, mib - 64 * 1024)
    await copy(other, id, 100)
    await db(pool).insert(restorations).values({ id, createdAt: new Date(0) })
    await db(other).insert(restorations).values({ id })
    await expect(replaceArchive(settings(pool), archive, signal())).rejects.toMatchObject({ status: 507, code: 'QUOTA' })
    expect(await readdir(backupDirectory(pool))).toEqual([id + '.zip'])
    expect(await fileInfo(db(pool), file.id)).toBeUndefined()
    expect((await pool.query("select id from app.entries where title like 'Входящая заметка%'")).rows).toEqual([])

    await expect(availableBackups(pool)).resolves.toEqual([])
    expect(await readdir(backupDirectory(pool))).not.toContain(id + '.zip')
    expect(await readdir(backupDirectory(other))).toEqual([id + '.zip'])
    expect(await availableBackups(other)).toMatchObject([{ id }])
    await expect(truncate(ownCopy, 0)).rejects.toMatchObject({ code: 'ENOENT' })

    const result = await replaceArchive(settings(pool), archive, signal())
    expect(await availableBackups(pool)).toEqual([result.backup])
    expect(await filesFor(pool).readBytes(file.id, file.size)).toEqual(Buffer.from('Данные архива'))
    expect(await filesFor(other).readBytes(file.id, file.size)).toEqual(Buffer.from('Данные архива'))
  }
  finally { await archive.dispose() }
})
