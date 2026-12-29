import { getQuery, type H3Event } from 'h3'
import { z } from 'zod'
import { messageSchema } from '../../shared/commands'
import { noteWriteSchema } from '../../shared/notes'
import { decideRuleSuggestion } from '../assistant/rule-suggestions'
import { changeNote, listNotes, readNote } from '../engine'
import { parse } from '../engine/errors'
import type { ApiContext, ApiRequest } from './api'
import { readJson } from './body'

const editNote = z.strictObject({
  clientId: messageSchema.shape.clientId,
  editId: z.uuid().optional(),
  note: noteWriteSchema,
})
const notesQuery = z.union([
  z.strictObject({ id: z.uuid().toLowerCase() }),
  z.strictObject({
    sectionId: z.uuid().toLowerCase().optional(),
    q: z.string().trim().max(200).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  }),
])

export function noteRoutes({ pool, timeZone, checkQuota }: ApiContext) {
  function read(event: H3Event) {
    const query = parse(notesQuery, getQuery(event))
    if ('id' in query) return readNote({ pool, id: query.id })
    return listNotes({ pool, sectionId: query.sectionId ?? null, query: query.q, offset: query.offset, limit: 50 })
  }

  async function edit({ event, onCommit }: ApiRequest) {
    // Текст до 100 000 символов с учётом экранирования JSON.
    const { clientId, editId, note } = parse(editNote, await readJson(event, 1280))
    if (!('remove' in note)) await checkQuota()
    // source участвует в проверке повторного запроса.
    return changeNote(note, { pool, timeZone, onCommit, source: 'Правка заметки', clientId, editId })
  }

  async function decideSuggestion({ event, onCommit }: ApiRequest) {
    const input = await readJson(event)
    if ((input as { decision?: string } | null)?.decision !== 'decline') await checkQuota()
    const result = await decideRuleSuggestion(pool, input)
    onCommit({ targets: ['memory', 'chats'] })
    return result
  }

  return { read, edit, decideSuggestion }
}
