import { today } from '@internationalized/date'
import type { PlannerDrop } from './usePlannerArrange'
import { previewPage } from '~/utils/plannerPreview'
import type { EntryResult } from '#shared/planner'
import { taskGroups, type PlannerTasks, type TaskGroup, type TaskPage, type TaskRequest, type TaskRow } from '#shared/planner-tasks'

export type TaskLocation = { group: TaskGroup } | { branch: string }
type HeldRow = { location: TaskLocation, row: TaskRow, index: number, clickedAt: number, groupId?: string }

const pageSize = 50
const maxPage = 5000
const activeGroups = taskGroups.filter(group => group !== 'history')
const emptyPage: TaskPage = { items: [] }

function getPage(snapshot: PlannerTasks | undefined, target: TaskLocation) {
  return ('group' in target ? snapshot?.groups[target.group] : snapshot?.branches[target.branch]) ?? emptyPage
}

function key(target: TaskLocation) {
  return 'group' in target ? target.group : target.branch
}

function mergePage(before: TaskPage, page: TaskPage): TaskPage {
  const rows = new Map(before.items.map(item => [item.id, item]))
  for (const item of page.items) rows.set(item.id, item)
  return { items: [...rows.values()], next: page.next }
}

function pagination(targets: TaskLocation[], settings: (target: TaskLocation) => NonNullable<TaskRequest['groups']>[TaskGroup]) {
  const groups: NonNullable<TaskRequest['groups']> = {}
  const expanded: NonNullable<TaskRequest['expanded']> = {}
  for (const target of targets) {
    const page = settings(target)
    if (!page) continue
    if ('group' in target) groups[target.group] = page
    else expanded[target.branch] = page
  }
  return { groups, expanded }
}

export function usePlannerTasks(
  filter: () => Pick<TaskRequest, 'query' | 'tag'>,
  timeZone: () => string,
  revision: () => number,
  changed: () => void,
) {
  const api = useNoteApi()
  const offerUndo = useEntryUndo(changed)
  const snapshot = shallowRef<PlannerTasks>()
  const moving = shallowRef<PlannerDrop>()
  const paused = ref(false)
  let deferred = false
  const localDay = ref(today(timeZone()).toString())
  const historyOpen = ref(false)
  const expanded = reactive(new Set<string>())
  const limits = new Map<string, number>()
  const loading = ref(false)
  const failed = ref(false)
  const held = reactive(new Map<string, HeldRow>())
  let request: AbortController | undefined
  let foldTimer: ReturnType<typeof setTimeout> | undefined
  let retryPage: TaskLocation | undefined

  const schedule = useTimeBoundary(() => {
    const now = today(timeZone()).toString()
    if (now !== localDay.value || snapshot.value?.groups.quick?.items.some(entry => expired(entry.expiresAt))) {
      localDay.value = now
      void reload()
    }
    scheduleRead()
  })

  function expired(at: string | null) {
    return at !== null && Date.parse(at) <= Date.now()
  }

  function scheduleRead() {
    const now = Date.now()
    const midnight = today(timeZone()).add({ days: 1 }).toDate(timeZone()).getTime()
    const deadline = getPage(snapshot.value, { group: 'quick' }).items.reduce((next, entry) => {
      const expiresAt = entry.expiresAt ? Date.parse(entry.expiresAt) : Infinity
      return expiresAt > now ? Math.min(next, expiresAt) : next
    }, midnight)
    schedule(performance.now() + deadline - now)
  }

  function read(body: TaskRequest, controller: AbortController) {
    return api<PlannerTasks>('/planner/tasks', { method: 'POST', body: { ...filter(), ...body }, signal: controller.signal })
  }

  async function load(target?: TaskLocation) {
    if (paused.value) {
      deferred = true
      return
    }
    deferred = false
    request?.abort()
    const controller = new AbortController()
    request = controller
    loading.value = true
    failed.value = false
    retryPage = target
    try {
      const previous = snapshot.value
      const oldPage = getPage(previous, target ?? { group: 'today' })
      const targets: TaskLocation[] = target ? [target] : [
        ...activeGroups.map(group => ({ group })),
        ...(historyOpen.value ? [{ group: 'history' as const }] : []),
        ...Array.from(expanded, branch => ({ branch })),
      ]
      const loaded = await read(!previous && !historyOpen.value && !expanded.size && !target ? {} : pagination(targets, current => ({
        limit: target ? pageSize : Math.min(maxPage, limits.get(key(current)) ?? pageSize),
        ...(target && oldPage.next && { after: oldPage.next }),
      })), controller)
      if (controller.signal.aborted) return
      if (target && previous && loaded.today !== previous.today) return void reload()

      // Восстанавливаем глубину чтения после SSE. Границы дня у всех частей должны совпадать.
      if (!target) {
        let pages = pagination(targets, current => continuation(loaded, current))
        while (Object.keys(pages.groups).length || Object.keys(pages.expanded).length) {
          const more = await read(pages, controller)
          if (controller.signal.aborted) return
          if (more.today !== loaded.today) return void reload()
          for (const location of targets) {
            if ('group' in location && more.groups[location.group]) {
              loaded.groups[location.group] = mergePage(getPage(loaded, location), getPage(more, location))
            }
            else if ('branch' in location && more.branches[location.branch]) {
              loaded.branches[location.branch] = mergePage(getPage(loaded, location), getPage(more, location))
            }
          }
          loaded.overdue = more.overdue
          loaded.overdueCount = more.overdueCount
          pages = pagination(targets, current => continuation(loaded, current))
        }
      }

      if (target && previous) {
        const page = mergePage(oldPage, getPage(loaded, target))
        snapshot.value = {
          ...loaded, groups: {
            ...previous.groups, ...('group' in target && { [target.group]: page }),
          }, branches: {
            ...previous.branches, ...('branch' in target && { [target.branch]: page }),
          },
        }
        limits.set(key(target), Math.max(limits.get(key(target)) ?? pageSize, page.items.length))
      }
      else snapshot.value = loaded
      scheduleRead()
    }
    catch {
      if (!controller.signal.aborted) failed.value = true
    }
    finally {
      if (!controller.signal.aborted) {
        loading.value = false
        request = undefined
      }
    }
  }

  function continuation(snapshot: PlannerTasks, target: TaskLocation) {
    const page = getPage(snapshot, target)
    const remaining = (limits.get(key(target)) ?? pageSize) - page.items.length
    if (page.next && remaining > 0) return { after: page.next, limit: Math.min(maxPage, remaining) }
  }

  const reload = () => load()
  const retry = () => load(retryPage)

  function more(target: TaskLocation) {
    const page = getPage(snapshot.value, target)
    if (loading.value || !page.next) return
    limits.set(key(target), Math.max(limits.get(key(target)) ?? pageSize, page.items.length + pageSize))
    void load(target)
  }

  function toggleBranch(id: string) {
    if (expanded.delete(id)) return
    expanded.add(id)
    if (loading.value || limits.has(id)) void reload()
    else void load({ branch: id })
  }

  function toggleHistory() {
    historyOpen.value = !historyOpen.value
    if (!historyOpen.value) return
    if (loading.value || limits.has('history')) void reload()
    else void load({ group: 'history' })
  }

  function page(target: TaskLocation): TaskPage {
    const data = previewPage(getPage(snapshot.value, target), moving.value, key(target), localDay.value, timeZone())
    if (!held.size) return data
    const items = data.items.filter(item => !held.has(item.id))
    for (const [id, entry] of held) {
      if (key(entry.location) === key(target)) {
        items.splice(entry.index, 0, data.items.find(row => row.id === id) ?? entry.row)
      }
    }
    return { items, next: data.next }
  }

  function startMark(location: TaskLocation, row: TaskRow, checked: boolean) {
    if ('group' in location && location.group === 'history') return
    const index = page(location).items.findIndex(item => item.id === row.id)
    if (index >= 0) held.set(row.id, { location, row, index, clickedAt: performance.now(), ...(checked ? {} : { groupId: '' }) })
    clearTimeout(foldTimer)
  }

  function finishMark(id: string, checked: boolean, result?: EntryResult) {
    const current = held.get(id)
    if (current) {
      if (checked && result) current.groupId = result.groupId
      else held.delete(id)
    }
    clearTimeout(foldTimer)
    if (!held.size || [...held.values()].some(entry => entry.groupId === undefined)) return
    const delay = Math.max(...[...held.values()].map(entry => entry.clickedAt)) + 2500 - performance.now()
    foldTimer = setTimeout(() => {
      for (const [id, entry] of held) {
        held.delete(id)
        if (entry.groupId) offerUndo(entry.groupId, 'Выполнено')
      }
    }, Math.max(0, delay))
  }

  watch([() => filter().query, () => filter().tag, timeZone], () => {
    snapshot.value = undefined
    historyOpen.value = !!(filter().query || filter().tag)
    expanded.clear()
    limits.clear()
    held.clear()
    clearTimeout(foldTimer)
    localDay.value = today(timeZone()).toString()
    void reload()
  }, { immediate: true })
  watch(revision, () => { void reload() })
  watch(paused, (value) => { if (!value && deferred) void reload() })
  onScopeDispose(() => {
    request?.abort()
    clearTimeout(foldTimer)
  })

  return { snapshot, localDay, expanded, historyOpen, loading, failed, paused, moving, retry, more, toggleBranch, toggleHistory, page, startMark, finishMark }
}
