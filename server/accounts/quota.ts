import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { inArray, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { entryFileTokens } from '../../shared/entry-links'
import { fileKey, maxFileSize } from '../../shared/files'
import { db, withTransaction, type Tx } from '../db'
import { exclusive } from '../db/maintenance'
import { changeGroups, entries, files, journal, messageFiles, messages } from '../db/schema'
import { EngineError } from '../engine/errors'
import { pages } from '../export/staging'
import { backupDirectory, bindFiles, filesDirectory, storedFileId } from '../files/storage'
import { HttpError } from '../http/errors'

const mib = 1024 * 1024
const writeAllowance = 50 * mib
const undoRetention = 30 * 24 * 60 * 60 * 1000

type Storage = {
  registry: Pool
  accountId: string
  uploads: Map<string, number>
  pending: Promise<void>
}
const bindings = new WeakMap<Pool, Storage>()

export function bindStorage(pool: Pool, directory: string, registry: Pool, accountId: string) {
  bindFiles(pool, directory)
  bindings.set(pool, { registry, accountId, uploads: new Map(), pending: Promise.resolve() })
}

export async function databaseBytes(executor: Pool | Tx) {
  const connection = 'execute' in executor ? executor : db(executor)
  // В восстановлении каталог транзакции уже указывает на новые таблицы.
  // Старые файлы ждут COMMIT, а промежуточные таблицы лежат вне app и data.
  const { rows } = await connection.execute<{ bytes: string }>(sql`
    select coalesce(sum(pg_total_relation_size(c.oid)), 0)::text as bytes
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('app', 'data') and c.relkind in ('r', 'm', 'S')`)
  return Number(rows[0]!.bytes)
}

async function limits(storage: Storage) {
  const { rows: [account] } = await storage.registry.query<{ empty_bytes: string, quota_mb: number | null }>(
    'select empty_bytes, quota_mb from public.accounts where id = $1', [storage.accountId],
  )
  if (!account) throw new HttpError(403, 'FORBIDDEN', 'Аккаунт недоступен.')
  return { empty: Number(account.empty_bytes), quota: account.quota_mb === null ? null : account.quota_mb * mib }
}

async function diskNames(directory: string) {
  try { return (await readdir(directory, { withFileTypes: true })).filter(file => file.isFile()).map(file => file.name) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function directoryBytes(directory: string, include: (name: string) => boolean) {
  let bytes = 0
  for (const name of await diskNames(directory)) {
    if (!include(name)) continue
    try {
      const file = await lstat(join(directory, name))
      if (file.isFile()) bytes += file.size
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return bytes
}

const uploadId = (name: string) => name.endsWith('.part') ? name.slice(0, -5) : name
const backupBytes = (pool: Pool) => directoryBytes(backupDirectory(pool), name =>
  name.endsWith('.zip') && storedFileId.test(name.slice(0, -4)))
const dataBytes = async (executor: Pool | Tx, empty: number) => Math.max(0, await databaseBytes(executor) - empty)

async function usage(pool: Pool, empty: number, excluded?: Map<string, number>) {
  const sizes = await Promise.all([
    dataBytes(pool, empty),
    directoryBytes(filesDirectory(pool), (name) => {
      const id = uploadId(name)
      return storedFileId.test(id) && !excluded?.has(id)
    }),
    backupBytes(pool),
  ])
  return sizes.reduce((total, size) => total + size, 0)
}

export async function storageUsage(pool: Pool) {
  const storage = bindings.get(pool)
  return storage ? usage(pool, (await limits(storage)).empty) : 0
}

const removals = new Set([
  'removeGoal', 'archiveSection', 'archiveCollection', 'archiveField', 'archiveOption',
  'archiveRelation', 'deleteRecord', 'delete', 'archiveQuick', 'remove',
])

export async function checkWriteQuota(pool: Pool, commands?: readonly { op: string }[]) {
  if (commands?.every(command => removals.has(command.op))) return
  const storage = bindings.get(pool)
  if (!storage) return
  const { empty, quota } = await limits(storage)
  if (quota !== null && await usage(pool, empty) >= quota + writeAllowance) {
    throw new HttpError(507, 'QUOTA', 'Место для новых записей закончилось. Освободите место в профиле.')
  }
}

const uploadQuota = () => new HttpError(507, 'QUOTA', 'Для файла не хватает места. Освободите место в профиле.')

function serialize<T>(storage: Storage, action: () => T | Promise<T>) {
  const next = storage.pending.then(action)
  storage.pending = next.then(() => {}, () => {})
  return next
}

export function reserveUpload(pool: Pool, id: string, length?: number) {
  const storage = bindings.get(pool)
  if (!storage) return
  return serialize(storage, async () => {
    const { empty, quota } = await limits(storage)
    let reserved = length ?? maxFileSize
    if (quota !== null) {
      const occupied = await usage(pool, empty, storage.uploads)
      const pending = [...storage.uploads.values()].reduce((total, size) => total + size, 0)
      const free = quota - occupied - pending
      if (free <= 0 || (length !== undefined && length > free)) throw uploadQuota()
      reserved = Math.min(reserved, free)
    }
    storage.uploads.set(id, reserved)
    return {
      check(size: number) { if (quota !== null && size > reserved) throw uploadQuota() },
      release: () => serialize(storage, () => { storage.uploads.delete(id) }),
    }
  })
}

export async function checkRestoreQuota(pool: Pool, attachmentBytes: number, restored?: Tx) {
  const storage = bindings.get(pool)
  if (!storage) return
  const { empty, quota } = await limits(storage)
  if (quota === null) return
  const [backup, database] = await Promise.all([
    backupBytes(pool),
    restored ? dataBytes(restored, empty) : 0,
  ])
  if (attachmentBytes + backup + database > quota) {
    throw new HttpError(507, 'QUOTA', 'Архив и копии восстановления превышают квоту. Освободите место в профиле.')
  }
}

export async function purgeFiles(pool: Pool) {
  const storage = bindings.get(pool)
  if (!storage) return
  await exclusive(pool, async () => {
    if (storage.uploads.size) throw new EngineError('BUSY', 'Дождитесь окончания загрузки файлов.')
    const remaining = await withTransaction(pool, async (tx) => {
      const pending = await tx.select({ id: messages.id }).from(messages).where(sql`${messages.status} = 'processing'`).limit(1)
      if (pending.length) throw new EngineError('BUSY', 'Дождитесь ответа в чате и повторите очистку.')

      const referenced = new Set<string>()
      const signal = new AbortController().signal
      const now = new Date()
      const after = new Date(now.getTime() - undoRetention)
      for await (const batch of pages<{ body: string }>(tx, signal, sql`
        select ${entries.body} as body from ${entries}
        where not ${entries.archived} and (${entries.expiresAt} is null or ${entries.expiresAt} > ${now.toISOString()}::timestamptz)
          and strpos(${entries.body}, '![[') > 0
        union all
        select snapshot->>'body' as body from ${journal} join ${changeGroups} on ${changeGroups.id} = ${journal.groupId}
          cross join lateral (values (${journal.before}), (${journal.after})) as revision(snapshot)
        where ${journal.kind} = 'entry' and ${changeGroups.createdAt} >= ${after.toISOString()}::timestamptz
          and strpos(snapshot->>'body', '![[') > 0`, 64)) {
        for (const { body } of batch) for (const token of entryFileTokens(body)) referenced.add(fileKey(token.name))
      }

      const candidates = await tx.select({ id: files.id, name: files.name }).from(files).where(sql`
        not exists (select from ${messageFiles} where ${messageFiles.fileId} = ${files.id})`)
      const unused = candidates.filter(file => !referenced.has(fileKey(file.name))).map(file => file.id)
      for (let start = 0; start < unused.length; start += 1000) {
        await tx.delete(files).where(inArray(files.id, unused.slice(start, start + 1000)))
      }
      return new Set((await tx.select({ id: files.id }).from(files)).map(file => file.id))
    })

    const directory = filesDirectory(pool)
    for (const name of await diskNames(directory)) {
      const id = uploadId(name)
      if (storedFileId.test(id) && !remaining.has(name)) await rm(join(directory, name), { force: true })
    }
  })
}
