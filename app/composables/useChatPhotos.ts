import { maxFileSize, type FileInfo } from '#shared/files'
import { RequestError } from './useNoteApi'
import type { ChatView } from './useNoteChat'

export const maxChatPhotos = 5
const photoTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']

export type DraftPhoto = {
  id: string
  name: string
  source?: File
  file?: FileInfo
  error?: string
}

function supportedPhoto(file: File) {
  return photoTypes.includes(file.type) || (!file.type && /\.(jpe?g|png|webp|gif)$/i.test(file.name))
}

export function useChatPhotos() {
  const api = useNoteApi()
  const pending = new Map<string, AbortController>()

  async function upload(state: ChatView, photo: DraftPhoto) {
    if (!photo.source || pending.has(photo.id)) return
    const controller = new AbortController()
    pending.set(photo.id, controller)
    photo.error = undefined
    try {
      photo.file = await api<FileInfo>('/files', {
        method: 'POST', signal: controller.signal,
        binary: {
          body: photo.source, contentType: 'application/octet-stream', headers: {
            'X-NoteAI-Client-Id': photo.id,
            'X-NoteAI-File-Name': encodeURIComponent(photo.name),
            'X-NoteAI-Photo': '1',
          },
        },
      })
      photo.source = undefined
    }
    catch (error) {
      if (controller.signal.aborted) return
      const message = error instanceof RequestError ? error.message : 'Не удалось загрузить фото. Проверьте подключение.'
      if (error instanceof RequestError && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
        remove(state, photo.id)
        state.photoError = message
      }
      else photo.error = message
    }
    finally { pending.delete(photo.id) }
  }

  function add(state: ChatView, files: File[]) {
    const errors = new Set<string>()
    for (const source of files) {
      if (/\.hei[cf]$/i.test(source.name) || /^image\/hei[cf]/i.test(source.type)) {
        errors.add('Фото HEIC и HEIF не поддерживаются. Выберите JPEG, PNG, WebP или GIF без анимации.')
      }
      else if (!supportedPhoto(source)) errors.add('Поддерживаются JPEG, PNG, WebP и GIF без анимации.')
      else if (!source.size) errors.add('Нельзя приложить пустой файл.')
      else if (source.size > maxFileSize) errors.add('Фото больше 50 МБ.')
      else if (state.photos.length >= maxChatPhotos) errors.add('К сообщению можно приложить до пяти фото.')
      else {
        const id = newUuid()
        const photo = reactive<DraftPhoto>({ id, source, name: source.name || 'Фото' })
        state.photos.push(photo)
        void upload(state, photo)
      }
    }
    state.photoError = [...errors].join(' ')
  }

  function remove(state: ChatView, id: string) {
    state.photos = state.photos.filter(photo => photo.id !== id)
    pending.get(id)?.abort()
  }

  onBeforeUnmount(() => { for (const controller of pending.values()) controller.abort() })
  return { add, remove, retry: upload }
}
