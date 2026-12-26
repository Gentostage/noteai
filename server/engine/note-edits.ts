import { and, eq } from 'drizzle-orm'
import type { z } from 'zod'
import type { noteWriteSchema } from '../../shared/notes'
import type { Tx } from '../db'
import { changeGroups, journal, noteEditRequests, type Change } from '../db/schema'
import { EngineError } from './errors'

export type NoteWrite = z.infer<typeof noteWriteSchema>

// У памяти и ежедневника одна сессия автосохранения на открытый редактор.
export async function saveEdit(tx: Tx, kind: 'rule' | 'entry', input: { id?: string, expectedVersion?: number }, editId: string, context: {
  requestId: string, source: string, schemaVersion: number, expectedSchemaVersion?: number,
}, write: () => Promise<Change>) {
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
  const [ongoing] = await requests().where(eq(noteEditRequests.editId, editId)).limit(1)
  if (ongoing) {
    const [entry] = await tx.select({ after: journal.after }).from(journal)
      .where(and(eq(journal.groupId, ongoing.groupId), eq(journal.position, 0)))
    // Совпадение с последним сохранённым снимком не позволяет присоединить к сессии чужую правку.
    if (!input.id || input.id !== ongoing.refs[kind] || input.expectedVersion !== entry?.after.version) {
      throw new EngineError('CONFLICT', 'Эта сессия редактирования больше не соответствует текущей версии записи.')
    }
  }
  const change = await write()
  const refs = { [kind]: change.after.id }
  let groupId = ongoing?.groupId
  if (groupId) {
    await tx.update(journal).set({ after: change.after }).where(and(eq(journal.groupId, groupId), eq(journal.position, 0)))
  }
  else {
    const [group] = await tx.insert(changeGroups).values({ clientId: `note-edit:${editId}`, source, schemaVersion, refs }).returning({ id: changeGroups.id })
    groupId = group!.id
    await tx.insert(journal).values({ ...change, groupId, position: 0 })
  }
  const note = { id: change.after.id, version: change.after.version }
  await tx.insert(noteEditRequests).values({ clientId: requestId, editId, groupId, version: note.version })
  return { groupId, refs, schemaVersion: ongoing?.schemaVersion ?? schemaVersion, note }
}
