import type { BoardSummary } from '#shared/boards'
import type { Command } from '#shared/commands'
import type { SectionMeta } from '#shared/model'
import type { EntryCommand } from '#shared/planner'
import { RequestError } from './useNoteApi'
import type { useSidebarFocus } from './useSidebarFocus'
import type { SidebarEntry, SidebarGroup, useSidebarTree } from './useSidebarTree'
import type { useWorkspacePanel } from './useWorkspacePanel'

type GroupTarget = { type: 'group', key: SidebarGroup }
export type SectionTarget = { type: 'section', section: SectionMeta, schemaVersion?: number }
export type BoardTarget = { type: 'board', board: BoardSummary }
type EntryTarget = { type: 'entry', entry: SidebarEntry }
type CreateTarget = { type: 'create', entry: SidebarEntry }
type CreateBoardTarget = { type: 'createBoard' }
export type MenuTarget = EntryTarget | SectionTarget | BoardTarget | GroupTarget
type EditTarget = MenuTarget | CreateTarget | CreateBoardTarget

type SidebarEditingProps = {
  sections: SectionMeta[]
  boards: BoardSummary[]
  groupNames: Record<SidebarGroup, string>
  saveGroup: (key: SidebarGroup, name: string) => Promise<void>
  beforeChange: ReturnType<typeof useWorkspacePanel>['beforeChange']
}
type SidebarEditingEmit =
  & ((event: 'entriesChanged') => void)
  & ((event: 'sectionsChanged') => void)
  & ((event: 'boardsChanged') => void)
  & ((event: 'openNote', id: string) => void)
  & ((event: 'openBoard', id: string) => void)

const newEntryKey = 'new-entry'
const newBoardKey = 'new-board'
const initialColumns = ['Идеи', 'В работе', 'Готово']

function editingGroup(target: Exclude<EditTarget, GroupTarget>): SidebarGroup {
  if (target.type === 'section') return 'tables'
  if (target.type === 'board' || target.type === 'createBoard') return 'boards'
  return 'notes'
}

export function useSidebarEditing(
  props: SidebarEditingProps,
  tree: ReturnType<typeof useSidebarTree>,
  sidebarFocus: ReturnType<typeof useSidebarFocus>,
  emit: SidebarEditingEmit,
) {
  const { groups } = tree
  const { focus, rowButton, restoreFocus, rovingId } = sidebarFocus
  const api = useNoteApi()
  const toast = useToast()
  const entryAction = useEntryAction(() => emit('entriesChanged'))
  const boardAction = useEntryAction(() => emit('boardsChanged'))
  const edit = shallowRef<EditTarget>()
  const name = ref('')
  const busy = ref(false)
  let editOpener: HTMLElement | undefined
  let editOriginal = ''
  let pendingFolderFocus: { id: string, parentId: string | null } | undefined
  let sectionRetry: { key: string, clientId: string } | undefined

  const editId = computed(() => edit.value && targetId(edit.value))
  const startingTitle = computed(() => {
    const target = edit.value
    return target?.type === 'create' ? (target.entry.folder ? 'Новая папка' : 'Новая заметка') : undefined
  })

  const temporaryEntry = computed(() => {
    const target = edit.value
    return target?.type === 'entry' || target?.type === 'create' ? target.entry : undefined
  })
  const visibleSections = computed(() => {
    const target = edit.value
    if (target?.type === 'section' && !props.sections.some(section => section.id === target.section.id)) {
      return [...props.sections, target.section]
    }
    return props.sections
  })
  const visibleBoards = computed(() => {
    const target = edit.value
    if (target?.type === 'board' && !props.boards.some(board => board.id === target.board.id)) {
      return [...props.boards, target.board]
    }
    return props.boards
  })

  function targetId(target: EditTarget) {
    if (target.type === 'group') return target.key
    if (target.type === 'section') return target.section.id
    if (target.type === 'board') return target.board.id
    if (target.type === 'createBoard') return newBoardKey
    return target.entry.id
  }

  function targetTitle(target: MenuTarget) {
    if (target.type === 'group') return props.groupNames[target.key]
    if (target.type === 'section') return target.section.name
    if (target.type === 'board') return target.board.title || 'Без названия'
    return tree.titleOf(target.entry)
  }

  function followTreeChange() {
    // При переносе из другой вкладки поле остаётся на той же строке с исходной версией.
    if (edit.value?.type === 'entry') {
      const entry = tree.byId.value.get(edit.value.entry.id) ?? edit.value.entry
      tree.expandTo(entry.parentId)
    }
    if (!pendingFolderFocus) return
    const { id, parentId } = pendingFolderFocus
    if (!tree.byId.value.has(id)) return
    pendingFolderFocus = undefined
    tree.expandTo(parentId)
    rovingId.value = id
    void nextTick(() => {
      if (document.activeElement === document.body || document.activeElement === rowButton(parentId ?? 'notes')) focus(rowButton(id), true)
    })
  }

  function stopEdit(fallback?: string, returnFocus = true) {
    const opener = editOpener
    edit.value = undefined
    editOpener = undefined
    if (returnFocus) restoreFocus(opener, fallback)
  }

  function beginEdit(target: EditTarget, opener?: HTMLElement) {
    if (busy.value) return
    pendingFolderFocus = undefined
    editOpener = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : undefined)
    if (target.type === 'entry' || target.type === 'create') {
      tree.expandTo(target.entry.parentId)
      rovingId.value = target.entry.id
      name.value = target.entry.title
    }
    else {
      if (target.type !== 'group') groups[editingGroup(target)] = true
      if (target.type === 'createBoard') name.value = ''
      else if (target.type === 'board') name.value = target.board.title
      else name.value = targetTitle(target)
    }
    editOriginal = name.value
    edit.value = target
  }

  function startCreate(folder: boolean, parentId: string | null, opener?: HTMLElement) {
    if (parentId && !tree.byId.value.get(parentId)?.folder) return
    if (folder && tree.path(parentId).length >= 5) return
    beginEdit({
      type: 'create',
      entry: { id: newEntryKey, title: '', version: 0, parentId, folder },
    }, opener)
  }

  function startCreateBoard(opener?: HTMLElement) {
    beginEdit({ type: 'createBoard' }, opener)
  }

  function toggleGroup(group: SidebarGroup) {
    const target = edit.value
    if (target && target.type !== 'group' && groups[group] && editingGroup(target) === group) {
      if (busy.value) return
      stopEdit(group, false)
    }
    groups[group] = !groups[group]
  }

  async function changeSection(target: SectionTarget, title?: string) {
    const sectionId = target.section.id
    const command: Command = title === undefined
      ? { op: 'archiveSection', sectionId } : { op: 'renameSection', sectionId, name: title }
    const key = JSON.stringify(command)
    if (sectionRetry?.key !== key) sectionRetry = { key, clientId: newClientId() }
    await api('/plan', {
      method: 'POST',
      body: { clientId: sectionRetry.clientId, commands: [command], expectedSchemaVersion: target.schemaVersion },
    })
    sectionRetry = undefined
    emit('sectionsChanged')
  }

  function notifyError(error: unknown) {
    toast.add({
      color: 'error',
      title: error instanceof RequestError ? error.message : 'Не удалось сохранить. Проверьте подключение.',
    })
    if (error instanceof RequestError && [404, 409].includes(error.status)) emit('sectionsChanged')
  }

  async function saveName() {
    const target = edit.value
    const title = name.value.trim()
    if (!target || !title || busy.value) return
    const key = targetId(target)
    if (target.type === 'group' && props.groupNames[target.key] !== editOriginal) {
      toast.add({ color: 'error', title: 'Название группы изменилось в другом окне. Отмените ввод и начните заново.' })
      return
    }
    if (title === editOriginal) return stopEdit(key)
    busy.value = true
    try {
      if (target.type === 'group') {
        await props.saveGroup(target.key, title)
      }
      else if (target.type === 'section') await changeSection(target, title)
      else if (target.type === 'board') {
        const { id, version } = target.board
        if (!await boardAction.send({ op: 'update', id, expectedVersion: version, title })) return
      }
      else if (target.type === 'createBoard') {
        const columns: EntryCommand[] = initialColumns.map(columnTitle => ({
          op: 'create', area: 'boards', parentId: '$board', folder: true, title: columnTitle,
        }))
        const result = await boardAction.send([{ op: 'create', area: 'boards', ref: 'board', folder: true, title }, ...columns])
        const id = result?.refs.board
        if (!id) return
        stopEdit('boards')
        emit('openBoard', id)
        return
      }
      else if (target.type === 'entry') {
        const { id, version } = target.entry
        if (!await props.beforeChange(id)) return
        if (!await entryAction.send({ op: 'update', id, expectedVersion: version, title })) return
      }
      else {
        const { parentId, folder } = target.entry
        if (parentId && !await props.beforeChange(parentId)) return
        const result = await entryAction.send({ op: 'create', area: 'notes', parentId, folder, title })
        const id = result?.entries[0]?.id
        if (!id) return
        if (!folder) {
          stopEdit(parentId ?? 'notes', false)
          emit('openNote', id)
          return
        }
        pendingFolderFocus = { id, parentId }
        stopEdit(tree.byId.value.has(id) ? id : parentId ?? 'notes')
        return
      }
      stopEdit(key)
    }
    catch (error) {
      notifyError(error)
    }
    finally { busy.value = false }
  }

  function cancelName() {
    const target = edit.value
    if (!target || busy.value) return
    if (target.type === 'createBoard') return stopEdit('boards')
    stopEdit(target.type === 'create' ? target.entry.parentId ?? 'notes' : targetId(target))
  }

  async function moveEntry(entry: SidebarEntry, parentId: string | null, height: number) {
    if (busy.value || !tree.canMove(entry, parentId, height)) return false
    busy.value = true
    try {
      if (!await props.beforeChange(entry.id)) return false
      const saved = await entryAction.send({ op: 'move', id: entry.id, expectedVersion: entry.version, parentId })
      if (!saved) return false
      tree.expandTo(parentId)
      return true
    }
    catch (error) {
      notifyError(error)
      return false
    }
    finally { busy.value = false }
  }

  async function pinEntry(entry: SidebarEntry) {
    if (busy.value || entry.folder) return
    busy.value = true
    try {
      const version = await props.beforeChange(entry.id, entry.version)
      if (version !== false) await entryAction.send({ op: 'pin', id: entry.id, expectedVersion: version, pinned: !entry.pinned })
    }
    finally { busy.value = false }
  }

  return {
    edit, name, busy, editId, startingTitle, temporaryEntry, visibleSections, visibleBoards,
    targetId, targetTitle, followTreeChange, beginEdit, startCreate, startCreateBoard, toggleGroup, saveName, cancelName,
    entryAction, boardAction, changeSection, notifyError, moveEntry, pinEntry,
  }
}
