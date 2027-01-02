import { parseDate, today } from '@internationalized/date'
import type { EntryPreview } from '#shared/planner'
import type { PlannerCalendar } from '#shared/planner-calendar'
import type { PlannerTasks, TaskPage } from '#shared/planner-tasks'
import { calendarGrid, calendarWeekStart } from '~/utils/plannerCalendar'
import { calendarEntries, previewCalendar, previewPage } from '~/utils/plannerPreview'
import { usePlannerArrange, type PlannerDrop } from './usePlannerArrange'
import { RequestError } from './useNoteApi'

type CalendarProps = { day: string, week: boolean, timeZone: string, desktop: boolean, revision: number }

export function usePlannerCalendar(
  props: CalendarProps,
  root: Readonly<Ref<HTMLElement | null>>,
  changed: () => void,
  select: (day: string) => void,
) {
  const api = useNoteApi()
  const toast = useToast()
  const todayKey = ref(today(props.timeZone).toString())
  const selected = computed(() => parseDate(props.day))
  const days = computed(() => {
    if (!props.week) return [props.day]
    const first = props.desktop ? calendarWeekStart(selected.value) : selected.value
    return Array.from({ length: props.desktop ? 7 : 3 }, (_, i) => first.add({ days: i }).toString())
  })
  const range = computed(() => {
    const { weeks, first, last } = calendarGrid(selected.value, props.desktop)
    const end = days.value.at(-1)!
    return {
      dates: [...new Set([...weeks.flat().map(date => date.toString()), ...days.value])],
      path: `/planner/calendar?from=${first}&to=${end > last.toString() ? end : last}`,
    }
  })
  const snapshot = shallowRef<PlannerCalendar>()
  const shelf = shallowRef<TaskPage>({ items: [] })
  const loadedFor = shallowRef<{ path: string, zone: string }>()
  const ready = computed(() => loadedFor.value?.path === range.value.path && loadedFor.value.zone === props.timeZone)
  const loading = ref(false)
  const failed = ref(false)
  const pending = reactive(new Set<string>())
  const retries = new Map<string, { version: number, done: boolean, clientId: string }>()
  const entries = computed(() => snapshot.value && calendarEntries(snapshot.value, shelf.value))
  const saved = shallowRef<PlannerDrop>()
  const arrange = usePlannerArrange(root, {
    timeZone: () => props.timeZone,
    entry: id => entries.value?.get(id),
    locked: () => !ready.value || loading.value || failed.value || !!pending.size || !!saved.value,
    saved: (move) => { saved.value = move },
    changed,
  })
  const move = computed(() => arrange.pending.value ?? saved.value)
  const paused = computed(() => arrange.held.value || !!arrange.pending.value)
  const locked = computed(() => loading.value || failed.value || !!move.value)
  const shown = computed(() => snapshot.value && previewCalendar(snapshot.value, range.value.dates, props.timeZone, move.value))
  const undated = computed(() => previewPage(shelf.value, move.value, 'undated', todayKey.value, props.timeZone, true))
  const children = computed(() => Map.groupBy(props.desktop ? shown.value?.snapshot.undatedTasks ?? [] : [], row => row.parentId))
  const markedDays = computed(() => new Set([...shown.value?.items ?? []].filter(([, rows]) => rows.length).map(([day]) => day)))
  let request: AbortController | undefined
  let deferred = false

  const schedule = useTimeBoundary(syncClock)
  function syncClock() {
    const date = today(props.timeZone)
    const previous = todayKey.value
    if (date.toString() !== previous) {
      if (paused.value) {
        deferred = true
        return
      }
      todayKey.value = date.toString()
      if (props.day === previous) select(todayKey.value)
      void load()
    }
    const next = date.add({ days: 1 }).toDate(props.timeZone).getTime()
    schedule(performance.now() + next - Date.now())
  }

  async function readShelf(signal: AbortSignal, more: boolean) {
    const count = shelf.value.items.length
    const limit = more ? count + 50 : Math.max(50, count)
    let page: TaskPage = more ? shelf.value : { items: [] }
    do {
      const cursor = { after: page.next, limit: Math.min(5000, limit - page.items.length) }
      const result = await api<PlannerTasks>('/planner/tasks', {
        method: 'POST', body: { shelf: true, groups: { undated: cursor } }, signal,
      })
      const data = result.groups.undated!
      page = { items: [...page.items, ...data.items], next: data.next }
    } while (page.next && page.items.length < limit)
    return page
  }

  async function load(more = false) {
    if (paused.value) {
      deferred = true
      return
    }
    request?.abort()
    const active = new AbortController()
    request = active
    const path = range.value.path
    const zone = props.timeZone
    loading.value = true
    failed.value = false
    try {
      const [next, undated] = await Promise.all([
        more ? snapshot.value : api<PlannerCalendar>(path, { signal: active.signal }),
        readShelf(active.signal, more),
      ])
      if (active.signal.aborted) return
      const focused = document.activeElement
      const trigger = focused instanceof HTMLElement && root.value?.contains(focused) && focused.dataset.entryId
        ? focused : undefined
      snapshot.value = next
      shelf.value = undated
      loadedFor.value = { path, zone }
      saved.value = undefined
      if (trigger) {
        await nextTick()
        if (!trigger.isConnected && document.activeElement === document.body) {
          const replacement = root.value?.querySelector<HTMLElement>(
            `[data-testid="${trigger.dataset.testid}"][data-entry-id="${trigger.dataset.entryId}"]`,
          )
          const selected = root.value?.querySelector<HTMLElement>('[data-selected="true"]')
          const target = replacement ?? selected
          target?.focus({ preventScroll: true })
        }
      }
    }
    catch {
      if (!active.signal.aborted) failed.value = true
    }
    finally {
      if (request === active) {
        request = undefined
        loading.value = false
      }
    }
  }

  async function mark(entry: EntryPreview) {
    if (entry.done === null || pending.has(entry.id) || locked.value) return
    const done = !entry.done
    let retry = retries.get(entry.id)
    if (retry?.version !== entry.version || retry.done !== done) {
      retry = { version: entry.version, done, clientId: newClientId() }
      retries.set(entry.id, retry)
    }
    pending.add(entry.id)
    try {
      await api('/planner/entries', { method: 'POST', body: {
        clientId: retry.clientId, commands: [{ op: 'mark', id: entry.id, expectedVersion: entry.version, done }],
      } })
      retries.delete(entry.id)
      changed()
    }
    catch (error) {
      if (error instanceof RequestError && error.status < 500) retries.delete(entry.id)
      toast.add({ color: 'error', title: error instanceof RequestError ? error.message : 'Не удалось изменить отметку.' })
      void load()
    }
    finally { pending.delete(entry.id) }
  }

  watch(paused, (value) => {
    if (!value && deferred) {
      deferred = false
      if (today(props.timeZone).toString() !== todayKey.value) syncClock()
      else void load()
    }
  })
  watch([() => range.value.path, () => props.timeZone, () => props.revision], () => void load(), { immediate: true })
  watch(() => props.timeZone, syncClock, { immediate: true })
  onScopeDispose(() => request?.abort())
  return {
    days, todayKey, shown, markedDays, children, pending, ready, loading, failed, locked,
    undated, dragging: arrange.dragging, load, mark,
  }
}
