import type { DueReminder } from '#shared/reminders'

// Только окна одного браузера. В хранилище не остаётся текста напоминаний.
export function useReminderNotifications(open: (item: DueReminder) => void) {
  const storage = useAccountStorage()
  const preferenceKey = storage.key('desktop-reminders')
  const shownKey = storage.key('shown-reminders')
  const lockName = storage.key('visible-window')
  function allowedHere() {
    try { return (localStorage.getItem(preferenceKey) ?? (storage.legacy ? localStorage.getItem('noteai:desktop-reminders') : null)) === '1' }
    catch { return false }
  }
  const available = typeof window.Notification !== 'undefined' && !!navigator.locks
  const allowed = ref(allowedHere())
  const permission = ref(available ? Notification.permission : undefined)
  const enabled = computed(() => allowed.value && permission.value === 'granted')
  const requesting = ref(false)
  const error = ref('')
  const description = computed(() => {
    if (!available) return 'Этот браузер не поддерживает уведомления на компьютере.'
    if (permission.value === 'denied') return 'Уведомления запрещены. Разрешите их в настройках браузера.'
    return error.value || 'Напоминания поверх других окон, пока NoteAI открыт'
  })
  let current: Notification | undefined
  let showing: string[] = []
  let release: (() => void) | undefined
  let active = true

  function close() {
    current?.close()
    current = undefined
    showing = []
  }

  // Пока есть видимое окно, его общая блокировка не даёт фоновым вкладкам вывести уведомление.
  // Эксклюзивная блокировка и квитанция защищают от одновременного и запоздалого повтора.
  function visibility() {
    release?.()
    release = undefined
    if (!available) return
    permission.value = Notification.permission
    if (!enabled.value || !document.hidden) close()
    if (!enabled.value || document.hidden) return
    const visible = new Promise<void>((resolve) => { release = resolve })
    void navigator.locks.request(lockName, { mode: 'shared' }, () => visible)
  }

  async function toggle(wanted: boolean) {
    if (!available || requesting.value) return
    error.value = ''
    requesting.value = true
    try {
      if (wanted) {
        permission.value = await Notification.requestPermission()
        if (permission.value !== 'granted') return
      }
      localStorage.setItem(preferenceKey, wanted ? '1' : '0')
      allowed.value = wanted
      visibility()
    }
    catch { error.value = 'Не удалось сохранить настройку. Проверьте разрешения браузера.' }
    finally { requesting.value = false }
  }

  function notify(incoming: DueReminder[], all: DueReminder[], describe: (item: DueReminder) => string) {
    if (showing.some(id => !all.some(item => item.clientId === id))) close()
    if (!incoming.length || !enabled.value || !document.hidden) return
    void navigator.locks.request(lockName, { ifAvailable: true }, (lock) => {
      if (!lock || !active || !enabled.value || !document.hidden) return
      const seen = new Set<string>(JSON.parse(localStorage.getItem(shownKey) ?? (storage.legacy ? localStorage.getItem('noteai:shown-reminders') : null) ?? '[]'))
      const fresh = incoming.filter(item => !seen.has(item.clientId))
      const [first] = fresh
      if (!first) return
      const single = fresh.length === 1
      close()
      current = new Notification(single ? first.title : 'Напоминания', {
        tag: storage.key('reminder'), body: single ? describe(first) : fresh.map(item => item.title).join(' · '),
      })
      showing = fresh.map(item => item.clientId)
      localStorage.setItem(shownKey, JSON.stringify(all.map(item => item.clientId)))
      current.onclick = () => {
        window.focus()
        if (single) open(first)
        close()
      }
    }).catch(() => {
      error.value = 'Системные уведомления недоступны. Напоминания останутся в приложении.'
      allowed.value = false
      close()
    })
  }

  function sync(event: StorageEvent) {
    if (event.key !== preferenceKey) return
    allowed.value = allowedHere()
    visibility()
  }
  function suspend() {
    release?.()
    release = undefined
    close()
  }
  onMounted(() => {
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pageshow', visibility)
    window.addEventListener('focus', visibility)
    window.addEventListener('pagehide', suspend)
    window.addEventListener('storage', sync)
    visibility()
  })
  onBeforeUnmount(() => {
    active = false
    document.removeEventListener('visibilitychange', visibility)
    window.removeEventListener('pageshow', visibility)
    window.removeEventListener('focus', visibility)
    window.removeEventListener('pagehide', suspend)
    window.removeEventListener('storage', sync)
    suspend()
  })
  return { enabled, notify, settings: reactive({ enabled, description, requesting, available, toggle }) }
}
