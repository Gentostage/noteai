import { formatCell } from '#shared/format'
import type { DueReminder, ReminderAction, ReminderPage } from '#shared/reminders'
import { takeReminderAddress } from '~/utils/reminderAddress'
import { RequestError } from './useNoteApi'

const path = '/planner/reminders'
const relative = new Intl.RelativeTimeFormat('ru-RU')
const batchSize = 1000
export const postponements = { '10m': 'На 10 минут', '1h': 'На час', tomorrow: 'До завтра, 9:00' }

export function useReminders(timeZone: string, openEntry: (id: string) => boolean, changed: () => void, plannerReady: () => boolean) {
  const api = useNoteApi()
  const toast = useToast()
  const session = useSession()
  const settings = useReminderNotifications()
  const pushEntryId = ref<string>()
  watch([pushEntryId, plannerReady], ([id, ready]) => {
    if (!id || !ready) return
    pushEntryId.value = undefined
    openEntry(id)
  })
  const { send, pending: marking } = useEntryAction(changed)
  const answering = ref(false)
  const busy = computed(() => answering.value || marking.value)
  const items = shallowRef<(DueReminder & { missed: boolean })[]>([])
  const now = ref(Date.now())
  let wake: ReturnType<typeof setTimeout>
  let tick: ReturnType<typeof setTimeout>
  let request: AbortController | undefined
  let alive = true
  let loaded = false

  function caption(item: DueReminder) {
    if (!item.startAt) return formatCell(item.startDate, { type: 'date', unit: null }, timeZone)
    const start = formatCell(item.startAt, { type: 'datetime', unit: null }, timeZone)
    const minutes = Math.ceil((Date.parse(item.startAt) - now.value) / 60_000)
    if (minutes === 60) return start + ', ' + relative.format(1, 'hour')
    return minutes > 0 && minutes < 60 ? start + ', ' + relative.format(minutes, 'minute') : start
  }

  function clock(offset: number) {
    clearTimeout(tick)
    now.value = Date.now() + offset
    if (items.value.length && !document.hidden) tick = setTimeout(() => clock(offset), 60_000 - (now.value % 60_000))
  }

  async function load() {
    if (!alive || document.hidden || !navigator.onLine) return
    const controller = new AbortController()
    request = controller
    try {
      const page = await api<ReminderPage>(path, { signal: controller.signal })
      if (controller.signal.aborted) return
      const time = Date.parse(page.serverNow)
      const previous = new Map(items.value.map(item => [item.clientId, item.missed]))
      // Карточку, которая уже была на экране в момент начала, не переводим в пропущенные.
      items.value = page.items.map(item => ({
        ...item, missed: previous.get(item.clientId) ?? (item.started && (!loaded || time - Date.parse(item.dueAt) > 60_000)),
      }))
      clock(time - Date.now())
      loaded = true
      if (page.nextAt) {
        const delay = Math.min(2_147_000_000, Math.max(50, Date.parse(page.nextAt) - time))
        wake = setTimeout(load, delay)
      }
    }
    catch {
      if (!controller.signal.aborted) wake = setTimeout(load, 15_000)
    }
  }

  function refresh() {
    if (!alive) return
    clearTimeout(wake)
    request?.abort()
    wake = setTimeout(load, 80)
  }

  async function respond(action: ReminderAction['action'], item?: DueReminder) {
    if (busy.value) return
    answering.value = true
    try {
      const clientIds = item ? [item.clientId] : items.value.map(item => item.clientId)
      for (let i = 0; i < clientIds.length; i += batchSize) {
        const reply = await api<{ changed: boolean }>(path, { method: 'POST', body: { action, clientIds: clientIds.slice(i, i + batchSize) } })
        if (reply.changed && action !== 'dismiss') {
          toast.add({ title: 'Отложено ' + postponements[action].toLowerCase(), progress: false, close: false })
        }
      }
    }
    catch (error) {
      toast.add({ color: 'error', title: error instanceof RequestError ? error.message : 'Не удалось сохранить. Проверьте подключение.' })
    }
    finally {
      answering.value = false
      refresh()
    }
  }

  function open(item: DueReminder) {
    if (!busy.value && openEntry(item.id)) void respond('dismiss', item)
  }

  async function complete(item: DueReminder) {
    if (busy.value || item.done === null) return
    const result = await send({ op: 'mark', id: item.id, expectedVersion: item.version, done: true })
    if (!result) return
    toast.add({
      title: 'Выполнено', progress: false, close: false,
      actions: [{ label: 'Отменить', closeOnClick: true, onClick: async () => {
        try {
          await api('/undo', { method: 'POST', notifySelf: true, body: { clientId: newClientId(), groupId: result.groupId } })
        }
        catch (error) {
          toast.add({ color: 'error', title: error instanceof RequestError ? error.message : 'Не удалось отменить отметку.' })
        }
      } }],
    })
  }

  function suspend() {
    clearTimeout(wake)
    clearTimeout(tick)
    request?.abort()
  }
  function resume() {
    if (document.hidden) suspend()
    else refresh()
  }
  onMounted(() => {
    const target = takeReminderAddress()
    if (target && target.accountId === session.value?.account.id) pushEntryId.value = target.entryId
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('pageshow', resume)
    window.addEventListener('pagehide', suspend)
    window.addEventListener('focus', refresh)
    window.addEventListener('online', refresh)
    resume()
  })
  onBeforeUnmount(() => {
    alive = false
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('pageshow', resume)
    window.removeEventListener('pagehide', suspend)
    window.removeEventListener('focus', refresh)
    window.removeEventListener('online', refresh)
    suspend()
  })
  return {
    refresh, settings,
    card: reactive({ items, busy, caption, respond, open, complete }),
  }
}
