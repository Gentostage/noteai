import type { BoardList, BoardSummary } from '#shared/boards'
import type { SidebarGroup } from '#shared/model'
import type { NotebookTree } from '#shared/planner'
import { entryDirty } from './useEntryDrafts'

type Group = SidebarGroup['id']
type ChatGroup = Group | 'other'

const clampWidth = (width: number) => Math.min(480, Math.max(200, width))

function readLayout(key: string, legacy: boolean) {
  const layout = { width: 270, hidden: false, chats: { tables: true, boards: false, notes: false, other: false } }
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? (legacy ? localStorage.getItem('noteai:layout') : null) ?? '{}')
    if (Number.isFinite(saved.width)) layout.width = clampWidth(saved.width)
    layout.hidden = saved.hidden === true
    for (const key of Object.keys(layout.chats) as ChatGroup[]) {
      if (typeof saved.chats?.[key] === 'boolean') layout.chats[key] = saved.chats[key]
    }
  }
  catch { /* При недоступном хранилище состояние живёт до закрытия страницы. */ }
  return layout
}

export function useWorkspacePanel(store: ReturnType<typeof useEntryDrafts>) {
  const api = useNoteApi()
  const toast = useToast()
  const storage = useAccountStorage()
  const layoutKey = storage.key('layout')
  const layout = reactive(readLayout(layoutKey, storage.legacy))
  const tree = shallowRef<NotebookTree['items']>([])
  const boards = shallowRef<BoardSummary[]>([])
  const settings = shallowRef<SidebarGroup[]>([])
  const groupNames = computed(() => ({
    tables: settings.value.find(item => item.id === 'tables')?.name ?? 'Таблицы',
    boards: settings.value.find(item => item.id === 'boards')?.name ?? 'Доски',
    notes: settings.value.find(item => item.id === 'notes')?.name ?? 'Заметки',
  }))
  const drafts = computed(() => store.drafts.value.filter(d => d.area === 'notes' || d.area === 'boards'))
  let treeRequest = 0
  let boardsRequest = 0
  let settingsRequest = 0

  function saveLayout() {
    try { localStorage.setItem(layoutKey, JSON.stringify(layout)) }
    catch { /* Настройки устройства необязательны. */ }
  }
  watch([() => layout.hidden, layout.chats], saveLayout, { deep: true })

  function resize(event: PointerEvent) {
    const handle = event.currentTarget as HTMLElement
    if (event.button !== 0) return
    handle.setPointerCapture(event.pointerId)
    handle.onpointermove = move => { layout.width = clampWidth(move.clientX) }
    handle.onlostpointercapture = () => {
      handle.onpointermove = null
      saveLayout()
    }
  }

  function adjustWidth(delta: number) {
    layout.width = clampWidth(layout.width + delta)
    saveLayout()
  }

  async function loadTree() {
    const token = ++treeRequest
    try {
      const result = await api<NotebookTree>('/planner/tree')
      if (token === treeRequest) tree.value = result.items
    }
    catch {
      if (token === treeRequest) toast.add({ color: 'error', title: 'Не удалось обновить дерево заметок',
        actions: [{ label: 'Повторить', onClick: loadTree }] })
    }
  }

  async function loadBoards() {
    const token = ++boardsRequest
    try {
      const result = await api<BoardList>('/boards')
      if (token === boardsRequest) boards.value = result.items
    }
    catch {
      if (token === boardsRequest) toast.add({ color: 'error', title: 'Не удалось обновить список досок',
        actions: [{ label: 'Повторить', onClick: loadBoards }] })
    }
  }

  async function loadGroups() {
    const token = ++settingsRequest
    try {
      const data = await api<SidebarGroup[]>('/sidebar')
      if (token === settingsRequest) settings.value = data
    }
    catch {
      if (token === settingsRequest) toast.add({ color: 'error', title: 'Не удалось загрузить названия групп',
        actions: [{ label: 'Повторить', onClick: loadGroups }] })
    }
  }

  async function saveGroup(id: Group, name: string) {
    const group = settings.value.find(item => item.id === id)
    if (!group) {
      void loadGroups()
      throw new Error('Пока нет связи. Повторите ещё раз.')
    }
    try {
      const saved = await api<SidebarGroup>('/sidebar', {
        method: 'PATCH', body: { id, name, clientId: newClientId(), expectedVersion: group.version },
      })
      settings.value = settings.value.map(item => item.id === id && item.version < saved.version ? saved : item)
    }
    catch (error) {
      void loadGroups()
      throw error
    }
  }

  const byId = computed(() => new Map(tree.value.map(item => [item.id, item])))
  function contains(parentId: string, id?: string) {
    while (id) {
      if (id === parentId) return true
      id = byId.value.get(id)?.parentId ?? undefined
    }
    return false
  }
  function beforeChange(id: string): Promise<boolean>
  function beforeChange(id: string, version: number): Promise<number | false>
  async function beforeChange(id: string, version?: number) {
    const pending = drafts.value.filter(draft => contains(id, draft.id ?? draft.parentId ?? undefined))
    for (const draft of pending) {
      const previousVersion = draft.version
      if (version !== undefined && draft.busy && !draft.conflict) await new Promise<void>((resolve) => {
        const stop = watch(() => draft.busy, (busy) => {
          if (busy) return
          stop()
          resolve()
        })
      })
      if (!draft.busy) await store.flush(draft)
      if (entryDirty(draft)) {
        toast.add({ title: 'Сначала сохраните правку заметки или разрешите конфликт.', color: 'error' })
        return false
      }
      // Продолжаем с новой версией только после своей правки исходной записи.
      if (version !== undefined && draft.id === id && version === previousVersion && draft.groupId) {
        version = draft.version ?? version
      }
    }
    return version ?? true
  }

  return { layout, tree, boards, groupNames, drafts, loadTree, loadBoards, loadGroups, saveGroup, resize, adjustWidth, beforeChange, contains }
}
