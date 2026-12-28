import { and, eq, inArray, isNull, or } from 'drizzle-orm'
import type { FileInfo } from '../../shared/files'
import type { db, Tx } from '../db'
import { files, messageFiles, transcriptions } from '../db/schema'

type Reader = Tx | ReturnType<typeof db>

export async function fileIdsForMessage(tx: Reader, id: string) {
  const rows = await tx.select({ fileId: messageFiles.fileId }).from(messageFiles)
    .where(eq(messageFiles.messageId, id)).orderBy(messageFiles.position)
  return rows.map(row => row.fileId)
}

export async function photosForMessages(tx: Reader, ids: string[]) {
  const result = new Map<string, FileInfo[]>()
  if (!ids.length) return result
  const rows = await tx.select({
    messageId: messageFiles.messageId, id: files.id, name: files.name, type: files.type,
    size: files.size, width: files.width, height: files.height,
  }).from(messageFiles).innerJoin(files, eq(files.id, messageFiles.fileId))
    .where(inArray(messageFiles.messageId, ids)).orderBy(messageFiles.position)
  for (const { messageId, ...file } of rows) {
    const list = result.get(messageId) ?? []
    list.push(file)
    result.set(messageId, list)
  }
  return result
}

// Диктовка бывает до создания чата. Связываем все её попытки только один раз,
// при отправке отредактированного черновика в той же области.
export async function attachDictation(tx: Tx, draftId: string, chatId: string, sectionId: string | null, messageId: string) {
  await tx.update(transcriptions).set({ chatId, messageId }).where(and(
    eq(transcriptions.draftId, draftId), isNull(transcriptions.messageId),
    or(isNull(transcriptions.chatId), eq(transcriptions.chatId, chatId)),
    sectionId ? eq(transcriptions.sectionId, sectionId) : isNull(transcriptions.sectionId),
  ))
}
