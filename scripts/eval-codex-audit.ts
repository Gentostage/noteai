import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

const auditFailed = 'Не удалось проверить, сохранил ли эфемерный прогон данные Codex.'
const dataSaved = 'Эфемерный прогон сохранил данные Codex.'

async function statIfExists(path: string) {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function sameFile(before: BigIntStats, after: BigIntStats) {
  return before.dev === after.dev && before.ino === after.ino
}

function sameVersion(before: BigIntStats, after: BigIntStats) {
  return sameFile(before, after) && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs
}

async function* files(directory: string): AsyncGenerator<[string, BigIntStats]> {
  const stat = await statIfExists(directory)
  if (!stat) return
  if (!stat.isDirectory()) throw new Error(auditFailed)
  for (const name of await readdir(directory)) {
    const path = join(directory, name)
    const entry = await lstat(path, { bigint: true })
    if (entry.isDirectory()) yield* files(path)
    else if (entry.isFile()) yield [path, entry]
    else throw new Error(auditFailed)
  }
}

async function* readText(path: string, snapshot: BigIntStats, offset = 0n, appendOnly = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const checkVersion = async () => {
      const current = await file.stat({ bigint: true })
      if (!current.isFile() || (!sameVersion(snapshot, current) && !(appendOnly && sameFile(snapshot, current) && current.size > snapshot.size))) {
        throw new Error(auditFailed)
      }
    }
    await checkVersion()
    const end = Number(snapshot.size)
    if (!Number.isSafeInteger(end)) throw new Error(auditFailed)
    const decoder = new StringDecoder('utf8')
    const buffer = Buffer.alloc(64 * 1024)
    for (let position = Number(offset); position < end;) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end - position), position)
      if (!bytesRead) throw new Error(auditFailed)
      yield decoder.write(buffer.subarray(0, bytesRead))
      position += bytesRead
    }
    yield decoder.end()
    await checkVersion()
  } finally {
    await file.close()
  }
}

async function historyHasThread(path: string, before: BigIntStats | undefined, threadIds: Set<string>) {
  const after = await statIfExists(path)
  if (!before && !after) return false
  if (!after?.isFile()) throw new Error(auditFailed)
  if (before && sameVersion(before, after)) return false
  if (before && (!sameFile(before, after) || after.size <= before.size)) throw new Error(auditFailed)

  function hasThread(line: string) {
    if (!line.trim()) return false
    const entry = JSON.parse(line) as { session_id?: unknown, thread_id?: unknown } | null
    const ids = [entry?.session_id, entry?.thread_id].filter(id => typeof id === 'string')
    if (!ids.length) throw new Error(auditFailed)
    return ids.some(id => threadIds.has(id))
  }

  let remainder = ''
  for await (const chunk of readText(path, after, before?.size, true)) {
    const lines = (remainder + chunk).split('\n')
    remainder = lines.pop() ?? ''
    if (lines.some(hasThread)) return true
  }
  return hasThread(remainder)
}

export async function startCodexAudit(home: string): Promise<(threadIds: readonly string[]) => Promise<void>> {
  const sessions = join(home, 'sessions')
  const history = join(home, 'history.jsonl')
  const memories = join(home, 'memories')
  try {
    const initialHome = await statIfExists(home)
    if (initialHome && !initialHome.isDirectory()) throw new Error(auditFailed)
    const initialHistory = await statIfExists(history)
    if (initialHistory && !initialHistory.isFile()) throw new Error(auditFailed)
    const initialMemories = new Map<string, BigIntStats>()
    for await (const [path, stat] of files(memories)) initialMemories.set(path, stat)

    async function foundData(threadIds: readonly string[]) {
      if (threadIds.some(id => !id)) throw new Error(auditFailed)
      const currentHome = await statIfExists(home)
      if ((currentHome && !currentHome.isDirectory()) || (initialHome && (!currentHome || !sameFile(initialHome, currentHome)))) {
        throw new Error(auditFailed)
      }

      const includesThread = (text: string) => threadIds.some(id => text.includes(id))
      for await (const [path] of files(sessions)) {
        if (includesThread(basename(path))) return true
      }
      if (await historyHasThread(history, initialHistory, new Set(threadIds))) return true

      const overlap = Math.max(0, ...threadIds.map(id => id.length - 1))
      for await (const [path, current] of files(memories)) {
        const previous = initialMemories.get(path)
        if (previous && sameVersion(previous, current)) continue
        if (includesThread(relative(memories, path))) return true
        let suffix = ''
        for await (const chunk of readText(path, current)) {
          const text = suffix + chunk
          if (includesThread(text)) return true
          suffix = overlap ? text.slice(-overlap) : ''
        }
      }
      return false
    }

    return async (threadIds) => {
      const saved = await foundData(threadIds).catch(() => { throw new Error(auditFailed) })
      if (saved) throw new Error(dataSaved)
    }
  } catch {
    throw new Error(auditFailed)
  }
}
