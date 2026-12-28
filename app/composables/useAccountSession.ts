import { attachmentUrl } from '#shared/files'

const sessionChangeKey = 'noteai:session-changed'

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
