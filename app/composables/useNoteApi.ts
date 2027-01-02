import type { Session } from '#shared/model'
import type { EntryExtension } from '#shared/planner'
import type { BlockedTask } from '#shared/planner-tasks'

export function useSession() {
  return useState<Session | null>('session', () => null)
}

export class RequestError extends Error {
  constructor(message: string, readonly status: number, readonly details?: {
    extension?: EntryExtension, fieldId?: string, field?: string, index?: number, blocked?: BlockedTask[], canMoveOthers?: boolean
  }, readonly code?: string) {
    super(message)
  }
}

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  body?: unknown
  binary?: { body: Blob, contentType: string, headers: Record<string, string> }
  signal?: AbortSignal
  notifySelf?: boolean
}

// Идентификатор живёт только в документе. При дублировании вкладки хранилища могут копироваться.
export function useWindowId() {
  return useState('noteai:window', newUuid).value
}

function readableError(path: string, error?: { code: string, message: string }) {
  if (!error?.message) return 'Не удалось получить ответ сервера.'
  if (error.code === 'CONFLICT' && error.message.includes('Объект изменился')) {
    return path === '/undo' ? 'После этого запись уже меняли. Отменить нельзя.' : 'Запись уже изменили. Откройте её заново.'
  }
  if (error.code === 'CONFLICT' && error.message.includes('Схема изменилась')) return 'Таблицу уже изменили. Откройте её заново.'
  return error.message
    .replace(/^Команда \d+ \(\w+\)\. /, '')
    .replace('в выбранной коллекции', 'в выбранной таблице')
    .replace('Группа изменений', 'Правка')
    .replace('Группа уже отменена', 'Уже отменено')
}

export function useNoteApi() {
  const base = useRuntimeConfig().public.apiBase.replace(/\/$/, '')
  const session = useSession()
  const account = session.value?.account.id
  const windowId = useWindowId()
  return async function api<T = unknown>(path: string, options: RequestOptions = {}): Promise<T> {
    if (account && session.value?.account.id !== account) throw new RequestError('Сеанс завершён. Войдите снова.', 401)
    const method = options.method ?? 'GET'
    const response = await fetch(base + path, {
      method, signal: options.signal, credentials: 'include',
      headers: {
        ...(account && { 'X-NoteAI-Account': account }),
        ...(method !== 'GET' && {
          'Content-Type': options.binary?.contentType ?? 'application/json', 'X-NoteAI': '1',
          ...(account && { 'X-NoteAI-Generation': session.value?.generation ?? '' }),
          ...(!options.notifySelf && { 'X-NoteAI-Window': windowId }),
          ...options.binary?.headers,
        }),
      },
      body: options.binary?.body ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
    })
    const result = await response.json().catch(() => null)
    if (account && session.value?.account.id !== account) throw new RequestError('Сеанс завершён. Войдите снова.', 401)
    if (response.status === 401 && account && ['UNAUTHORIZED', 'SESSION_EXPIRED'].includes(result?.error?.code)) session.value = null
    if (response.status === 409 && ['RESTORED', 'ACCOUNT_CHANGED'].includes(result?.error?.code)) window.location.reload()
    if (!response.ok || result === null) {
      throw new RequestError(readableError(path, result?.error), response.status, result?.error?.details, result?.error?.code)
    }
    return result as T
  }
}
