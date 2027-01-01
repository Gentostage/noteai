import type { FileInfo } from '#shared/files'

export type Submission = {
  clientId: string
  text: string
  chatId?: string | null
  sectionId: string | null
  photos?: FileInfo[]
  fileIds?: string[]
  voiceDraftId?: string
}

type ChatStorage = { key: (name: string) => string, legacy: boolean }

export function readPendingSubmissions(generation: string, storage: ChatStorage): Submission[] {
  try {
    const saved = sessionStorage.getItem(storage.key('pending-chats'))
    const legacy = !saved && storage.legacy
    const envelope = saved ? JSON.parse(saved) ?? {} : {}
    const storedGeneration = legacy ? sessionStorage.getItem('noteai:pending-generation') ?? 'initial' : envelope.generation
    if (storedGeneration !== generation) return []
    const data: unknown = legacy ? JSON.parse(sessionStorage.getItem('noteai:pending-chats') ?? '[]') : envelope.items
    const stored = Array.isArray(data) ? data.filter((item): item is Submission =>
      item && typeof item.clientId === 'string' && typeof item.text === 'string'
      && (item.chatId == null || typeof item.chatId === 'string')
      && (item.sectionId === null || typeof item.sectionId === 'string')) : []
    const previous = legacy ? JSON.parse(sessionStorage.getItem('noteai:pending') ?? 'null') : null
    if (typeof previous?.clientId === 'string' && typeof previous.text === 'string'
      && !stored.some(item => item.clientId === previous.clientId)) {
      // Прежнюю отправку без chatId продолжаем в последнем чате Главной.
      stored.push({ clientId: previous.clientId, text: previous.text, sectionId: null })
    }
    return stored
  }
  catch { return [] }
}

export function forgetPending(storage: ChatStorage) {
  try {
    sessionStorage.removeItem(storage.key('help-chat'))
    sessionStorage.removeItem(storage.key('pending-chats'))
    if (storage.legacy) {
      sessionStorage.removeItem('noteai:pending-chats')
      sessionStorage.removeItem('noteai:pending-generation')
      sessionStorage.removeItem('noteai:pending')
    }
  }
  catch { /* Хранилище недоступно. */ }
}

export function savePendingSubmissions(generation: string, storage: ChatStorage, submissions: ReadonlySet<{ pending?: Submission }>) {
  try {
    sessionStorage.setItem(storage.key('pending-chats'), JSON.stringify({ generation, items: [...submissions].map(state => state.pending) }))
  }
  catch { /* Запросы остаются в памяти вкладки. */ }
}
