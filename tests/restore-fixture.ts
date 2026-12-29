import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import type { Pool } from 'pg'
import { afterEach, beforeEach, vi } from 'vitest'
import { prepareExport } from '../server/export'
import { zip } from '../server/export/zip'
import { replaceArchive } from '../server/restore'
import { inspectArchive } from '../server/restore/preview'
import { unpack } from './export-archive'

export const restoreSettings = { timeZone: 'Asia/Tokyo', currency: 'CAD' }
export const settings = (pool: Pool) => ({ pool, ...restoreSettings })
export const context = (pool: Pool) => ({ ...settings(pool), source: 'Тест восстановления', clientId: randomUUID() })
export const signal = () => new AbortController().signal

export function privateStore() {
  let directory: string
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'restore-test-'))
    vi.stubEnv('NOTEAI_FILES_DIR', directory)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  })
  return () => directory
}

export async function capture(pool: Pool) {
  const snapshot = await prepareExport(settings(pool), signal())
  try {
    const bytes = await buffer(snapshot.stream)
    const parts = unpack(bytes)
    const data = JSON.parse(parts.get('noteai.json')!.toString())
    return { data, bytes, parts }
  }
  finally { await snapshot.dispose() }
}

export function pack(data: unknown, files: Map<string, Buffer> = new Map()) {
  const parts = new Map(files)
  parts.set('noteai.json', Buffer.from(JSON.stringify(data)))
  return buffer(zip(Array.from(parts, ([path, value]) => ({
    path, size: value.length, open: path.endsWith('/') ? undefined : async () => Readable.from([value]),
  })), new Date(), signal()))
}

export async function replace(pool: Pool, bytes: Buffer) {
  const archive = await inspectArchive(Readable.from([bytes]), signal())
  try { return await replaceArchive(settings(pool), archive, signal()) }
  finally { await archive.dispose() }
}
