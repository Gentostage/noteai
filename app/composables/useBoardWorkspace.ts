import type { Board } from '#shared/boards'
import type { EntryCommand, EntryDetail, EntryResult } from '#shared/planner'
import { RequestError } from './useNoteApi'

export function useBoardWorkspace(
  pages: ReturnType<typeof usePlannerPages>, active: ReturnType<typeof useWorkspaceSection>,
  panel: ReturnType<typeof useWorkspacePanel>,
) {
  const api = useNoteApi()
  const toast = useToast()
  const offerUndo = useEntryUndo(() => {
    void panel.loadBoards()
    void load()
  }, 'Вернуть')
  const id = computed(() => active.isBoards.value ? pages.board.value?.id : undefined)
  const cardId = computed(() => pages.board.value?.cardId)
  const board = shallowRef<Board>()
  const visible = computed(() => !!id.value && board.value?.id === id.value)
  const failed = ref(false)
  let request: AbortController | undefined
  let latestLoad: Promise<void> | undefined
  let opener: HTMLElement | undefined

  function open(boardId: string, card?: string, replace?: boolean) {
    if (active.waitForCatalog(() => open(boardId, card, replace))) return
    const sectionId = active.catalog.value?.boards?.id
    if (!sectionId) return
    if (boardId !== id.value || pages.overlay.value) {
      pages.go({ sectionId, board: { id: boardId } }, replace)
    }
    if (card && boardId === id.value && card !== cardId.value) {
      pages.go({ sectionId, board: { id: boardId, cardId: card } }, false)
    }
  }

  function moved(boardId: string, cardId: string) {
    pages.moveCard(boardId, cardId)
    void panel.loadBoards()
    if (board.value?.id === boardId) void load()
  }

  function fromCalendar({ boardId, cardId }: { boardId: string, cardId: string }) {
    const sectionId = active.catalog.value?.boards?.id
    if (sectionId) pages.go({ sectionId, board: { id: boardId, cardId } })
  }

  function showCard(card: string, button: HTMLElement) {
    if (!id.value) return
    opener = button
    open(id.value, card)
  }

  function copiedCard(card: string) {
    // Окно карточки уже запросило содержимое доски. Список для панели обновляем отдельно.
    void panel.loadBoards()
    if (!id.value) return
    opener = undefined
    pages.moveCard(id.value, card)
  }

  function undoable(groupId: string, title: string) {
    void panel.loadBoards()
    offerUndo(groupId, title)
  }

  watch(cardId, (current, previous) => {
    if (current || !previous) return
    if (id.value && !board.value) void load()
    if (visible.value) {
      const row = opener?.isConnected ? opener : document.querySelector<HTMLElement>(`[data-board-card="${CSS.escape(previous)}"]`)
      row?.focus({ preventScroll: true })
    }
    opener = undefined
  }, { flush: 'post' })

  async function fromChat(entryId: string) {
    const from = window.history.state
    try {
      const { entry, path } = await api<EntryDetail>('/planner/entries?' + new URLSearchParams({ id: entryId }))
      if (window.history.state !== from || entry.area !== 'boards') return
      open(path[0]?.id ?? entry.id, entry.folder ? undefined : entry.id, false)
      return true
    }
    catch {
      toast.add({ color: 'error', title: 'Не удалось открыть доску.' })
    }
  }

  function deleted(boardId: string) {
    if (boardId === id.value) pages.go({ sectionId: null }, true)
  }

  async function fetchBoard() {
    request?.abort()
    const boardId = id.value
    if (!boardId) return
    const controller = new AbortController()
    request = controller
    failed.value = false
    try {
      const result = await api<Board>('/boards?' + new URLSearchParams({ id: boardId }), { signal: controller.signal })
      if (!controller.signal.aborted && boardId === id.value) board.value = result
    }
    catch (error) {
      if (controller.signal.aborted || boardId !== id.value) return
      if (error instanceof RequestError && error.status === 404) {
        // Открытая карточка сама проверит перенос или конфликт с удалением.
        board.value = undefined
        if (!cardId.value) deleted(boardId)
        void panel.loadBoards()
      }
      else if (!visible.value) failed.value = true
      else toast.add({ color: 'error', title: 'Не удалось обновить доску.', actions: [{ label: 'Повторить', onClick: load }] })
    }
  }

  async function load() {
    // Собственное событие SSE может заменить запрос после сохранения. Следующую
    // правку разрешаем по версии последнего снимка, а не отменённого запроса.
    let pending = latestLoad = fetchBoard()
    await pending
    while (pending !== latestLoad) {
      pending = latestLoad
      await pending
    }
  }

  async function save(commands: EntryCommand[], clientId = newClientId()) {
    try {
      return await api<EntryResult>('/planner/entries', { method: 'POST', body: { clientId, commands } })
    }
    finally {
      if (commands.some(command => ['create', 'delete', 'copy', 'shelve'].includes(command.op))) void panel.loadBoards()
      await load()
    }
  }

  // Оставляем колонки на месте под связанной записью. При возврате обновляется только содержимое.
  watch(id, () => {
    if (id.value && board.value?.id !== id.value) board.value = undefined
    void load()
  }, { immediate: true })
  onBeforeUnmount(() => request?.abort())
  return { id, board, cardId, visible, failed, open, moved, showCard, copiedCard, undoable, fromChat, fromCalendar, deleted, load, save }
}
