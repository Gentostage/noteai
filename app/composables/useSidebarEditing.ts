import type { Command } from '#shared/commands'
import type { SectionMeta } from '#shared/model'
import { RequestError } from './useNoteApi'
import type { useSidebarFocus } from './useSidebarFocus'
import type { SidebarEntry, SidebarGroup, useSidebarTree } from './useSidebarTree'
import type { useWorkspacePanel } from './useWorkspacePanel'

type GroupTarget = { type: 'group', key: SidebarGroup }
export type SectionTarget = { type: 'section', section: SectionMeta, schemaVersion?: number }
type EntryTarget = { type: 'entry', entry: SidebarEntry }
type CreateTarget = { type: 'create', entry: SidebarEntry }
export type MenuTarget = EntryTarget | SectionTarget | GroupTarget
type EditTarget = MenuTarget | CreateTarget

type SidebarEditingProps = {
  sections: SectionMeta[]
  groupNames: Record<SidebarGroup, string>
  saveGroup: (key: SidebarGroup, name: string) => Promise<void>
  beforeChange: ReturnType<typeof useWorkspacePanel>['beforeChange']
}
type SidebarEditingEmit =
  & ((event: 'entriesChanged') => void)
  & ((event: 'sectionsChanged') => void)
  & ((event: 'openNote', id: string) => void)

const newEntryKey = 'new-entry'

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

  function targetId(target: EditTarget) {
    if (target.type === 'group') return target.key
    if (target.type === 'section') return target.section.id
    return target.entry.id
  }

  function targetTitle(target: MenuTarget) {
    if (target.type === 'group') return props.groupNames[target.key]
    if (target.type === 'section') return target.section.name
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
      if (target.type === 'section') groups.tables = true
      name.value = targetTitle(target)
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

  function toggleGroup(group: SidebarGroup) {
    const target = edit.value
    if (target && groups[group] && (group === 'notes' ? target.type === 'entry' || target.type === 'create' : target.type === 'section')) {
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
    edit, name, busy, editId, startingTitle, temporaryEntry, visibleSections,
    targetId, targetTitle, followTreeChange, beginEdit, startCreate, toggleGroup, saveName, cancelName,
    entryAction, changeSection, notifyError, moveEntry, pinEntry,
  }
}
