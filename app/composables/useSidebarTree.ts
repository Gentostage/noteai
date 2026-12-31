import type { SidebarGroup as Group } from '#shared/model'
import { entryTitle, type NotebookTree } from '#shared/planner'

export type SidebarGroup = Group['id']
export type SidebarEntry = NotebookTree['items'][number]
export type SidebarTreeRow = {
  entry: SidebarEntry
  depth: number
  position: number
  size: number
}

const collator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' })

function titleOf(entry: SidebarEntry) {
  return entryTitle({ title: entry.title, preview: '' })
}

export function useSidebarTree(items: () => SidebarEntry[], temporary: () => SidebarEntry | undefined) {
  const storage = useAccountStorage()
  const settingsKey = storage.key('sidebar-expansion')
  const groups = reactive<Record<SidebarGroup, boolean>>({ tables: true, boards: true, notes: true })
  const expanded = ref(new Set<string>())
  const byId = computed(() => new Map(items().map(entry => [entry.id, entry])))
  const folders = computed(() => items().filter(entry => entry.folder))
  const children = computed(() => {
    const byParent = new Map<string | null, SidebarEntry[]>()
    const unsaved = temporary()
    const entries = unsaved && !byId.value.has(unsaved.id) ? [...items(), unsaved] : items()
    for (const entry of entries) {
      const parent = entry.parentId && byId.value.has(entry.parentId) ? entry.parentId : null
      const siblings = byParent.get(parent) ?? []
      siblings.push(entry)
      byParent.set(parent, siblings)
    }
    for (const siblings of byParent.values()) {
      siblings.sort((a, b) => Number(b.folder) - Number(a.folder)
        || collator.compare(a.title, b.title) || collator.compare(a.id, b.id))
    }
    return byParent
  })
  const rows = computed(() => {
    const rows: SidebarTreeRow[] = []
    function visit(parent: string | null, depth: number) {
      const siblings = children.value.get(parent) ?? []
      siblings.forEach((entry, index) => {
        rows.push({ entry, depth, position: index + 1, size: siblings.length })
        if (entry.folder && expanded.value.has(entry.id)) visit(entry.id, depth + 1)
      })
    }
    visit(null, 0)
    return rows
  })

  function path(id: string | null) {
    const parents: SidebarEntry[] = []
    while (id && parents.length < 5) {
      const entry = byId.value.get(id)
      if (!entry?.folder) break
      parents.unshift(entry)
      id = entry.parentId
    }
    return parents
  }

  function expandTo(id: string | null) {
    groups.notes = true
    for (const folder of path(id)) expanded.value.add(folder.id)
  }

  function toggleFolder(id: string) {
    if (expanded.value.has(id)) expanded.value.delete(id)
    else expanded.value.add(id)
  }

  function folderHeight(id: string): number {
    return 1 + Math.max(0, ...(children.value.get(id) ?? [])
      .filter(entry => entry.folder && byId.value.has(entry.id))
      .map(entry => folderHeight(entry.id)))
  }

  function canMove(entry: SidebarEntry, destination: string | null, height: number) {
    if (!byId.value.has(entry.id) || destination === byId.value.get(entry.id)?.parentId) return false
    const location = path(destination)
    return (!destination || location.length > 0) && !location.some(folder => folder.id === entry.id)
      && location.length + height <= 5
  }

  onMounted(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(settingsKey) ?? (storage.legacy ? localStorage.getItem('noteai:sidebar-expansion') : null) ?? '{}')
      for (const group of Object.keys(groups) as SidebarGroup[]) {
        if (typeof saved?.[group] === 'boolean') groups[group] = saved[group]
      }
      if (Array.isArray(saved?.folders)) expanded.value = new Set(saved.folders.filter((id: unknown) => typeof id === 'string'))
    }
    catch {
      // Панель работает и без доступа к локальным настройкам браузера.
    }
  })

  watch([() => ({ ...groups }), () => [...expanded.value]], ([groupState, folders]) => {
    try { localStorage.setItem(settingsKey, JSON.stringify({ ...groupState, folders })) }
    catch {
      // Раскрытие остаётся доступным в текущем окне.
    }
  })

  return { groups, expanded, byId, children, folders, rows, path, expandTo, toggleFolder, folderHeight, canMove, titleOf }
}
