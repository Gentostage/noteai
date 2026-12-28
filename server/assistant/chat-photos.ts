import type { Pool } from 'pg'
import type { EntryCommand } from '../../shared/planner'
import { db } from '../db'
import { changeEntries, type ChangeContext } from '../engine'
import { EngineError } from '../engine/errors'
import { filesFor } from '../files/storage'
import { checkPhotos, modelPhotos } from '../files/photos'
import { photosForMessages } from './message-files'
import type { PhotoDraft } from './photo-plans'
import { ModelError, type ModelPhoto } from './provider'

export type PhotoHistory = { ids: string[], correction?: string }
export type ChatPhotos = NonNullable<Awaited<ReturnType<typeof chatPhotos>>>

// В историю кладём только ссылки на прежние сообщения этого чата. Байты
// предыдущего сообщения доступны отдельным вызовом, без произвольных ID файлов.
export async function chatPhotos(pool: Pool, messageId: string, previous: PhotoHistory | undefined, signal: AbortSignal, caption: string) {
  const database = db(pool)
  const current = (await photosForMessages(database, [messageId])).get(messageId)
  const ids = previous?.ids ?? []
  if (!current && !ids.length) return
  const store = filesFor(pool)
  const loaded = new Set<string>()
  const state = {
    sourceId: current ? messageId : previous?.correction,
    images: undefined as ModelPhoto[] | undefined,
    draft: undefined as PhotoDraft | undefined,
    async view(id = ids.at(-1)) {
      if (!id || !ids.includes(id)) throw new EngineError('SCOPE_VIOLATION', 'Выберите фото из этого чата.')
      if (state.sourceId && state.sourceId !== id) {
        throw new EngineError('VALIDATION', 'Для другого сообщения с фото начните новый запрос.')
      }
      state.sourceId = id
      if (loaded.has(id)) return
      const files = (await photosForMessages(database, [id])).get(id)
      if (!files) throw new EngineError('NOT_FOUND', 'Фото недоступно.')
      const photos = await modelPhotos(files, signal, store)
      loaded.add(id)
      return photos
    },
    async attach(commands: EntryCommand[], context: ChangeContext) {
      if (!caption.trim()) throw new EngineError('VALIDATION', 'Сохранить фото в запись можно по просьбе в сообщении.')
      const first = commands[0]
      if (commands.length !== 1 || !first || (first.op !== 'create' && first.op !== 'update')) {
        throw new EngineError('VALIDATION', 'Для фото нужен один create или update.')
      }
      if (first.op === 'update' && (!first.expectedVersion || Object.keys(first).some(k => !['op', 'id', 'expectedVersion'].includes(k)))) {
        throw new EngineError('VALIDATION', 'Чтобы прикрепить фото, укажите в update только id и expectedVersion. Текст и параметры записи сохранятся.')
      }
      const source = state.sourceId ?? ids.at(-1)
      if (!source) throw new EngineError('NOT_FOUND', 'Сначала добавьте фото.')
      state.sourceId = source
      const files = current ?? (await photosForMessages(database, [source])).get(source)
      if (!files?.length) throw new EngineError('NOT_FOUND', 'Фото недоступно.')
      if (!loaded.has(source)) await checkPhotos(database, files.map(file => file.id), store)
      const photoNames = files.map(file => file.name)
      const block = photoNames.map(name => '![[' + name + ']]').join('\n')
      const command = first.op === 'create'
        ? { ...first, title: first.title || 'Фото', body: [first.body, block].filter(Boolean).join('\n') }
        : { ...first, append: block }
      return changeEntries([command], { ...context, photoNames })
    },
  }
  if (current) {
    try { state.images = await modelPhotos(current, signal, store) }
    catch (error) {
      if (error instanceof EngineError) throw new ModelError(error.message)
      throw error
    }
    loaded.add(messageId)
  }
  return state
}
