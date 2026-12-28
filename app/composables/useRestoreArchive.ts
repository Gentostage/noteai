import type { RestoreBackup, RestorePreview, RestoreResult } from '#shared/restore'
import { RequestError } from '~/composables/useNoteApi'
import { afterRestore } from '~/utils/restored'

type RestoreDialog =
  | { kind: 'upload' }
  | { kind: 'preview', archive: RestorePreview }
  | { kind: 'backups' }
  | { kind: 'undo', backup: RestoreBackup }

function message(error: unknown, fallback: string) {
  return error instanceof RequestError ? error.message : fallback
}

function unavailable(error: unknown) {
  return error instanceof RequestError && (error.status === 404 || error.status === 410)
}

export function useRestoreArchive() {
  const api = useNoteApi()
  const restoreNotice = useAccountStorage().key('restored')
  const dialog = shallowRef<RestoreDialog>()
  const backups = shallowRef<RestoreBackup[]>([])
  const loadingBackups = ref(false)
  const operation = ref<'apply' | 'undo'>()
  const cancelling = ref(false)
  const error = ref('')
  const listError = ref('')
  const dialogError = ref('')
  const confirmationBlocked = ref(false)
  let listRequest: AbortController | undefined
  let uploadRequest: AbortController | undefined
  let expiryTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  function setBackups(list: RestoreBackup[]) {
    clearTimeout(expiryTimer)
    const now = Date.now()
    backups.value = list.filter(backup => Date.parse(backup.expiresAt) > now)
    if (backups.value.length) {
      const expiry = Math.min(...backups.value.map(backup => Date.parse(backup.expiresAt)))
      expiryTimer = setTimeout(() => setBackups(backups.value), expiry - now)
    }
  }

  async function loadBackups() {
    if (disposed) return
    listRequest?.abort()
    const request = new AbortController()
    listRequest = request
    loadingBackups.value = true
    try {
      const result = await api<{ backups: RestoreBackup[] }>('/restore', { signal: request.signal })
      if (!request.signal.aborted) {
        listError.value = ''
        setBackups(result.backups)
      }
    }
    catch (failure) {
      if (!request.signal.aborted) listError.value = message(failure, 'Не удалось загрузить список копий. Проверьте подключение.')
    }
    finally {
      if (listRequest === request) {
        listRequest = undefined
        loadingBackups.value = false
      }
    }
  }

  async function cancelPreview(id: string) {
    cancelling.value = true
    try { await api('/restore/cancel', { method: 'POST', body: { id } }) }
    catch (failure) {
      if (!disposed && !unavailable(failure)) error.value = message(failure, 'Не удалось отменить подготовку архива. Проверьте подключение.')
    }
    finally { cancelling.value = false }
  }

  function show(next?: RestoreDialog) {
    dialogError.value = ''
    confirmationBlocked.value = false
    dialog.value = next
  }

  function close() {
    if (operation.value) return
    const current = dialog.value
    const shouldCancel = current?.kind === 'preview' && !confirmationBlocked.value
    uploadRequest?.abort()
    show()
    if (shouldCancel) void cancelPreview(current.archive.id)
  }

  async function upload(file: File) {
    if (dialog.value || operation.value || cancelling.value) return
    error.value = ''
    show({ kind: 'upload' })
    const request = new AbortController()
    uploadRequest = request
    try {
      const archive = await api<RestorePreview>('/restore/preview', {
        method: 'POST', binary: { body: file, contentType: 'application/zip', headers: {} }, signal: request.signal,
      })
      if (request.signal.aborted) void cancelPreview(archive.id)
      else show({ kind: 'preview', archive })
    }
    catch (failure) {
      if (request.signal.aborted) return
      show()
      error.value = message(failure, 'Не удалось загрузить архив. Проверьте подключение.')
    }
    finally { if (uploadRequest === request) uploadRequest = undefined }
  }

  function chooseBackup(backup: RestoreBackup) {
    if (operation.value) return
    show({ kind: 'undo', backup })
  }

  async function confirm() {
    const current = dialog.value
    if ((current?.kind !== 'preview' && current?.kind !== 'undo') || operation.value || confirmationBlocked.value) return
    const applying = current.kind === 'preview'
    const action = applying ? 'apply' : 'undo'
    const id = applying ? current.archive.id : current.backup.id
    operation.value = action
    dialogError.value = ''
    try {
      let result: RestoreResult
      try { result = await api<RestoreResult>(`/restore/${action}`, { method: 'POST', body: { id } }) }
      catch (failure) {
        const unknownResult = !(failure instanceof RequestError) || failure.status < 400 || [502, 504].includes(failure.status)
        const missing = unavailable(failure)
        confirmationBlocked.value = unknownResult || missing || (applying && failure.status !== 503)
        dialogError.value = unknownResult
          ? 'Не удалось подтвердить замену. Обновите страницу, чтобы проверить данные.'
          : failure.message
        if (unknownResult) error.value = dialogError.value
        if ((!applying && missing) || unknownResult) void loadBackups()
        if (applying && disposed && !confirmationBlocked.value) void cancelPreview(id)
        return
      }
      if (!disposed) {
        error.value = ''
        setBackups([result.backup, ...backups.value.filter(backup => backup.id !== result.backup.id)])
      }
      try { afterRestore(result, restoreNotice) }
      catch { error.value = 'Данные заменены. Обновите страницу, чтобы их открыть.' }
      finally { show() }
    }
    finally { operation.value = undefined }
  }

  onScopeDispose(() => {
    disposed = true
    close()
    listRequest?.abort()
    clearTimeout(expiryTimer)
  })

  return { dialog, backups, loadingBackups, operation, cancelling, error, listError, dialogError, confirmationBlocked, loadBackups,
    upload, close, chooseBackup, showBackups: () => show({ kind: 'backups' }), confirm }
}
