import { and, desc, eq, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { noteWriteSchema } from '../../shared/notes'
import type { Tx } from '../db'
import { changeGroups, journal, noteEditRequests, type Change } from '../db/schema'
import { EngineError } from './errors'

export type NoteWrite = z.infer<typeof noteWriteSchema>

const stepPauseMs = 10 * 60_000

// Под той же блокировкой, что и запись, смотрим только на последний шаг журнала.
// Предыдущая версия уже проверена в writeEntries. До первого шага нового формата не дописываем.
async function precedingStep(tx: Tx, change: Change, prefix: string) {
  const { before, after } = change
  if (!before || !('body' in before) || !('body' in after)) return
  const pause = Date.parse(after.updatedAt) - Date.parse(before.updatedAt)
  if (pause < 0 || pause >= stepPauseMs) return
  const [last] = await tx.select({
    groupId: changeGroups.id, clientId: changeGroups.clientId, schemaVersion: changeGroups.schemaVersion,
    refs: changeGroups.refs, kind: journal.kind, version: sql<number>`(${journal.after}->>'version')::int`,
  }).from(changeGroups).leftJoin(journal, and(eq(journal.groupId, changeGroups.id), eq(journal.position, 0)))
    .orderBy(desc(changeGroups.position)).limit(1)
  if (last?.kind === 'entry' && last.clientId.startsWith(prefix)
    && last.refs.entry === before.id && last.version === before.version) return last
}

export async function saveEdit(tx: Tx, kind: 'rule' | 'entry', input: { id?: string, expectedVersion?: number }, editId: string, context: {
  requestId: string, source: string, schemaVersion: number, expectedSchemaVersion?: number, windowId?: string,
}, write: () => Promise<Change | Change[]>) {
  const { requestId, source, schemaVersion, expectedSchemaVersion } = context
  const receipt = {
    editId: noteEditRequests.editId, version: noteEditRequests.version,
    groupId: changeGroups.id, refs: changeGroups.refs, schemaVersion: changeGroups.schemaVersion,
  }
  const requests = () => tx.select(receipt).from(noteEditRequests).innerJoin(changeGroups, eq(changeGroups.id, noteEditRequests.groupId))
  const [previous] = await requests().where(eq(noteEditRequests.clientId, requestId))
  if (previous) {
    const sameWrite = input.id ? previous.refs[kind] === input.id && previous.version === (input.expectedVersion ?? 0) + 1
      : previous.refs[kind] && previous.version === 1
    if (previous.editId !== editId || !sameWrite) {
      throw new EngineError('CONFLICT', 'Этот clientId уже использован для другой правки.')
    }
    return {
      groupId: previous.groupId, schemaVersion: previous.schemaVersion, refs: previous.refs,
      note: { id: previous.refs[kind]!, version: previous.version },
    }
  }
  if (expectedSchemaVersion !== undefined && expectedSchemaVersion !== schemaVersion) {
    throw new EngineError('CONFLICT', 'Схема изменилась. Перечитайте каталог перед применением плана.', {
      expected: expectedSchemaVersion, actual: schemaVersion,
    })
  }
  // Память по-прежнему группируется по сессии открытого редактора.
  const [memory] = kind === 'rule' ? await requests().where(eq(noteEditRequests.editId, editId)).limit(1) : []
  if (memory) {
    const [entry] = await tx.select({ after: journal.after }).from(journal)
      .where(and(eq(journal.groupId, memory.groupId), eq(journal.position, 0)))
    // Совпадение с последним сохранённым снимком не позволяет присоединить к сессии чужую правку.
    if (!input.id || input.id !== memory.refs[kind] || input.expectedVersion !== entry?.after.version) {
      throw new EngineError('CONFLICT', 'Эта сессия редактирования больше не соответствует текущей версии записи.')
    }
  }
  const result = await write()
  const changes = Array.isArray(result) ? result : [result]
  const change = changes[0]!
  const refs = { [kind]: change.after.id }
  // Создание и сдвиг ветки не входят в шаг даже первой правкой.
  // Старые клиенты без идентификатора вкладки объединяют только один открытый редактор.
  const prefix = kind === 'entry' && input.id && changes.length === 1 ? `entry-step:${context.windowId ?? editId}:` : undefined
  const ongoing = prefix ? await precedingStep(tx, change, prefix) : memory
  let groupId = ongoing?.groupId
  if (groupId) {
    await tx.update(journal).set({ after: change.after }).where(and(eq(journal.groupId, groupId), eq(journal.position, 0)))
  }
  else {
    const clientId = kind === 'rule' ? `note-edit:${editId}` : (prefix ?? 'entry-edit:') + requestId
    const [group] = await tx.insert(changeGroups).values({ clientId, source, schemaVersion, refs }).returning({ id: changeGroups.id })
    groupId = group!.id
    for (let start = 0; start < changes.length; start += 1000) {
      await tx.insert(journal).values(changes.slice(start, start + 1000)
        .map((item, index) => ({ ...item, groupId: group!.id, position: start + index })))
    }
  }
  const note = { id: change.after.id, version: change.after.version }
  await tx.insert(noteEditRequests).values({ clientId: requestId, editId, groupId, version: note.version })
  return { groupId, refs, schemaVersion: ongoing?.schemaVersion ?? schemaVersion, note }
}
