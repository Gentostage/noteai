import type { RestoreResult } from '#shared/restore'

const notice = 'noteai:restored'
let reloading = false

export function afterRestore(result: RestoreResult) {
  // SSE и ответ на POST могут прийти в любом порядке.
  if (reloading) return
  reloading = true
  try { sessionStorage.setItem(notice, result.generation) }
  catch { /* Копия доступна в профиле и без хранилища браузера. */ }
  window.location.reload()
}

export function takeRestoreNotice(generation: string) {
  try {
    const id = sessionStorage.getItem(notice)
    sessionStorage.removeItem(notice)
    return id === generation
  }
  catch { return false }
}
