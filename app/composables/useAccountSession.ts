import type { AccountInfo } from '#shared/accounts'
import type { Session } from '#shared/model'
import type { RestoreResult } from '#shared/restore'
import { attachmentUrl } from '#shared/files'

const sessionChangeKey = 'noteai:session-changed'
const knownDeviceKey = 'noteai:known-device'

export function rememberDevice() {
  try { localStorage.setItem(knownDeviceKey, '1') }
  catch { /* Вход работает и без хранилища. */ }
}

export function knownDevice() {
  // До появления лендинга при входе и выходе уже ставили метку для остальных вкладок.
  try { return !!(localStorage.getItem(knownDeviceKey) || localStorage.getItem(sessionChangeKey)) }
  catch { return false }
}

export function notifySessionChanged() {
  try { localStorage.setItem(sessionChangeKey, newUuid()) }
  catch { /* Проверка сеанса при возвращении во вкладку работает без хранилища. */ }
}

export function onAccountSessionChanged(reload: () => void) {
  function onStorage(event: StorageEvent) {
    if (event.key === sessionChangeKey) reload()
  }
  onMounted(() => window.addEventListener('storage', onStorage))
  onBeforeUnmount(() => window.removeEventListener('storage', onStorage))
}

export function useAccountStorage() {
  const { id, admin } = useSession().value!.account
  return {
    key: (name: string) => `noteai:account:${id}:${name}`,
    legacy: admin,
  }
}

export function useAccountState<T>(name: string, init?: () => T) {
  return useState<T>(useAccountStorage().key(name), init)
}

export function useAccountResourceUrl() {
  const account = useSession().value!.account.id
  return (url: string) => `${url}${url.includes('?') ? '&' : '?'}account=${encodeURIComponent(account)}`
}

export function useAttachmentUrl() {
  const base = useRuntimeConfig().public.apiBase
  const resourceUrl = useAccountResourceUrl()
  return (id: string, download = false) => resourceUrl(attachmentUrl(base, id, download))
}

export function useWorkspaceAccount(session: Readonly<Ref<Session>>) {
  const storage = useAccountStorage()
  const api = useNoteApi()
  const toast = useToast()
  const account = shallowRef<AccountInfo>()
  const accountLoading = ref(false)
  const accountError = ref('')
  const quotaWarning = computed(() => accountQuotaWarning(account.value))
  const chatBlocked = computed(() => {
    const info = account.value
    if (info?.key === 'none') return 'Добавьте ключ модели в профиле, чтобы писать в чат.'
    if (info?.quotaMb && info.usedBytes >= (info.quotaMb + 50) * 1024 * 1024) return 'Освободите место, чтобы писать в чат.'
    return ''
  })
  let accountRevision = 0

  function updateAccount(info: AccountInfo) {
    accountRevision++
    account.value = info
    accountError.value = ''
    if (info.timeZone !== session.value.timeZone) window.location.reload()
  }

  async function refreshAccount() {
    if (accountLoading.value) return
    const revision = accountRevision
    accountLoading.value = true
    try {
      const info = await api<AccountInfo>('/account')
      if (revision === accountRevision) updateAccount(info)
    }
    catch (error) {
      if (revision === accountRevision) accountError.value = error instanceof RequestError ? error.message : 'Не удалось загрузить аккаунт.'
    }
    finally { accountLoading.value = false }
  }

  onMounted(() => {
    void refreshAccount()
    if (takeRestoreNotice(session.value.generation, storage.key('restored'))) {
      toast.add({
        title: 'Данные восстановлены', duration: 10000,
        actions: [{ label: 'Отменить', closeOnClick: true, onClick: async () => {
          try {
            afterRestore(await api<RestoreResult>('/restore/undo', { method: 'POST', body: { id: session.value.generation } }), storage.key('restored'))
          }
          catch (error) {
            toast.add({ color: 'error', title: error instanceof Error ? error.message : 'Не удалось вернуть копию.' })
          }
        } }],
      })
    }
  })

  return { account, accountError, accountLoading, quotaWarning, chatBlocked, updateAccount, refreshAccount }
}
