type PushState = { publicKey: string | null, subscriptionId: string | null, subscriptionHash: string | null }

function applicationKey(publicKey: string) {
  return Uint8Array.from(atob(publicKey.replaceAll('-', '+').replaceAll('_', '/')), character => character.charCodeAt(0))
}

async function subscriptionHash(device: PushSubscription) {
  // При смене ключей браузер может оставить прежний адрес.
  const { endpoint, keys } = device.toJSON()
  const identity = [endpoint, keys?.p256dh, keys?.auth].join('\n')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

function usableSubscription(subscription: PushSubscription, key: Uint8Array) {
  if (subscription.expirationTime !== null && subscription.expirationTime <= Date.now()) return false
  const serverKey = subscription.options.applicationServerKey
  return !!serverKey && serverKey.byteLength === key.length && new Uint8Array(serverKey).every((byte, i) => byte === key[i])
}

export function useReminderNotifications() {
  const api = useNoteApi()
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone || window.matchMedia('(display-mode: standalone)').matches
  const needsHomeScreen = ios && !standalone
  const supported = !needsHomeScreen && 'Notification' in window && 'PushManager' in window
    && 'serviceWorker' in navigator && !!window.crypto?.subtle

  const permission = ref(supported ? Notification.permission : undefined)
  const state = shallowRef<PushState>()
  const prepared = shallowRef<{ registration: ServiceWorkerRegistration, key: Uint8Array<ArrayBuffer> }>()
  const confirmed = ref(false)
  const enabled = computed(() => confirmed.value && permission.value === 'granted')
  const requesting = ref(false)
  const canRetry = ref(false)
  const notice = ref('')
  const available = computed(() => !!state.value?.publicKey && !!prepared.value && permission.value !== 'denied')
  const description = computed(() => {
    if (needsHomeScreen) return 'Для уведомлений нажмите «Поделиться» → «На экран Домой» и запустите NoteAI с иконки.'
    if (!supported) return 'Этот браузер не поддерживает уведомления.'
    if (state.value?.publicKey === null) return 'Уведомления на этой установке не настроены.'
    if (permission.value === 'denied') return ios
      ? 'Уведомления запрещены. Разрешите их в настройках уведомлений для этого приложения.'
      : 'Уведомления запрещены. Разрешите их в настройках браузера.'
    if (notice.value) return notice.value
    if (!prepared.value && requesting.value) return 'Проверяем уведомления на этом устройстве…'
    return 'Напоминания на этом устройстве'
  })
  let registration: ServiceWorkerRegistration | undefined
  let active = true

  function remove(subscriptionId: string) {
    return api<PushState>('/push', { method: 'DELETE', body: { subscriptionId } })
  }

  async function refresh() {
    if (!supported || !active || document.hidden || requesting.value) return
    const wasEnabled = enabled.value
    requesting.value = true
    canRetry.value = false
    permission.value = Notification.permission
    try {
      const current = await api<PushState>('/push')
      if (!active) return
      state.value = current
      if (!current.publicKey) {
        confirmed.value = false
        prepared.value = undefined
        return
      }

      if (!registration) {
        await navigator.serviceWorker.register('/push-sw.js', { updateViaCache: 'none' })
        registration = await navigator.serviceWorker.ready
      }
      const key = applicationKey(current.publicKey)
      const existing = await registration.pushManager.getSubscription()
      const usable = !!existing && usableSubscription(existing, key)
      const matches = !!current.subscriptionId && !!existing && current.subscriptionHash === await subscriptionHash(existing)
      if (!active) return
      permission.value = Notification.permission
      confirmed.value = usable && matches
      if (!enabled.value && current.subscriptionId) {
        state.value = await remove(current.subscriptionId)
        confirmed.value = false
      }
      // Ключ этой установки сменился или срок подписки истёк. Подготовим браузер
      // заранее, чтобы на iPhone вызов subscribe был первым действием по нажатию.
      if (existing && !usable) await existing.unsubscribe()
      if (enabled.value) notice.value = ''
      else if (wasEnabled || current.subscriptionId || existing) notice.value = 'Подписка больше не действует. Включите уведомления снова.'
      else if (!prepared.value) notice.value = ''
      prepared.value = { registration, key }
    }
    catch {
      prepared.value = undefined
      canRetry.value = true
      notice.value = 'Не удалось проверить уведомления. Проверьте подключение и повторите.'
    }
    finally { requesting.value = false }
  }

  async function toggle(wanted: boolean) {
    const deviceSettings = prepared.value
    if (!deviceSettings || !available.value || requesting.value || wanted === enabled.value) return
    requesting.value = true
    notice.value = ''
    try {
      if (wanted) {
        // Safari разрешает запрос подписки только непосредственно после жеста.
        const device = await deviceSettings.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: deviceSettings.key })
        if (!active) return
        const current = await api<PushState>('/push', { method: 'POST', body: device.toJSON() })
        state.value = current
        confirmed.value = !!current.subscriptionId && current.subscriptionHash === await subscriptionHash(device)
        if (current.publicKey && !confirmed.value) notice.value = 'Не удалось сохранить подписку. Включите уведомления снова.'
      }
      else {
        const previous = state.value
        if (!previous?.subscriptionId) return
        const device = await deviceSettings.registration.pushManager.getSubscription()
        const same = device && previous.subscriptionHash === await subscriptionHash(device)
        if (!active) return
        const current = await remove(previous.subscriptionId)
        state.value = current
        confirmed.value = !!current.subscriptionId && !!same && current.subscriptionHash === previous.subscriptionHash
        if (!current.subscriptionId && same) await device.unsubscribe()
      }
    }
    catch {
      notice.value = wanted
        ? 'Не удалось включить уведомления. Проверьте разрешения браузера и подключение.'
        : 'Не удалось выключить уведомления полностью. Проверьте подключение.'
    }
    finally {
      permission.value = Notification.permission
      requesting.value = false
    }
  }

  onMounted(() => {
    if (!supported) return
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('pageshow', refresh)
    window.addEventListener('focus', refresh)
    window.addEventListener('online', refresh)
    void refresh()
  })
  onBeforeUnmount(() => {
    active = false
    document.removeEventListener('visibilitychange', refresh)
    window.removeEventListener('pageshow', refresh)
    window.removeEventListener('focus', refresh)
    window.removeEventListener('online', refresh)
  })

  return reactive({ enabled, description, requesting, available, needsHomeScreen, canRetry, toggle, refresh })
}
