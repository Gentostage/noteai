import type { ChatEvent, ChatTarget, MessageItem } from '#shared/chat'
import type { FileInfo } from '#shared/files'
import type { DataChange } from '#shared/live'
import { readPendingSubmissions, savePendingSubmissions, type Submission } from '../utils/chatSubmissions'
import { hasChatDraft, useChatAreas, type ChatArea, type ChatView } from './useChatAreas'
import { useChatMessages } from './useChatMessages'
import { useChatStream, type ChatStreamEvent } from './useChatStream'
import { RequestError } from './useNoteApi'

const streamEvents = ['account', 'restored', 'ready', 'accepted', 'step', 'text', 'done', 'data_changed']

export function useNoteChat(
  onChanged: (changes?: DataChange[]) => void, refreshAccount: () => void,
  highlightChange: (change: DataChange, local: boolean) => void, openTarget: (target: ChatTarget) => void,
) {
  const api = useNoteApi()
  const windowId = useWindowId()
  const generation = useSession().value!.generation
  const storage = useAccountStorage()
  const submissions = new Set<ChatView>()
  const sentHere = new WeakSet<Submission>()
  // Только исходное отправление на этом соединении. Ни история, ни повтор
  // запроса из sessionStorage не дают разрешения сменить экран.
  let opening: { clientId: string, state: ChatView } | undefined
  function cancelOpening() { opening = undefined }
  let active: ChatArea | undefined
  const lifetime = { alive: true }
  let updateTimer: ReturnType<typeof setTimeout> | undefined
  const updates: DataChange[] = []
  const { refresh, loadMore, update, needsRefresh, invalidateTargets, confirmProposal, decideRule, ruleDecisions, decidePhoto, photoDecisions }
    = useChatMessages(api, lifetime, acknowledge, onChanged)
  const { chats, areaFor, makeChat, chatFor, editDraft, prefillDraft, select, create, openChat, refreshArea, changeChat, attach }
    = useChatAreas(api, lifetime, reopen)
  const streamUrl = useAccountResourceUrl()(useRuntimeConfig().public.apiBase.replace(/\/$/, '') + '/events')
  const { connected, disconnect } = useChatStream(streamUrl, streamEvents, onStreamEvent)

  for (const pending of readPendingSubmissions(generation, storage)) {
    const { chatId, sectionId } = pending
    const state = chatId ? chatFor(sectionId, chatId) : makeChat(sectionId)
    state.pending = pending
    submissions.add(state)
    if (!chatId) areaFor(sectionId).drafts.push(state)
  }

  // Справка открывается по обычному адресу. При перезагрузке возвращаем выбранную
  // переписку и текст из этой вкладки, не помещая их в URL, history или очередь отправки.
  function keepHelpChat(onHelp: () => boolean, area: ChatArea) {
    const key = storage.key('help-chat')
    try {
      const saved = sessionStorage.getItem(key)
      sessionStorage.removeItem(key)
      if (saved && onHelp()) {
        const draft = JSON.parse(saved)
        if (draft.generation === generation && draft.sectionId === area.sectionId && typeof draft.text === 'string'
          && (draft.chatId === null || typeof draft.chatId === 'string')) {
          const pending = draft.pendingId && area.drafts.find(item => item.pending?.clientId === draft.pendingId)
          const state = draft.chatId ? chatFor(area.sectionId, draft.chatId) : pending || makeChat(area.sectionId)
          if (!draft.chatId && !pending) area.drafts.push(state)
          editDraft(state, draft.text)
          if (typeof draft.voiceDraftId === 'string') state.voice.draftId = draft.voiceDraftId
          if (Array.isArray(draft.photos)) state.photos = draft.photos.flatMap((file: FileInfo) =>
            typeof file?.id === 'string' && typeof file.name === 'string' ? [{ id: file.id, name: file.name, file }] : [])
          area.selected = state
        }
      }
    }
    catch { /* Без хранилища текст доступен до перезагрузки. */ }
    function save(event: PageTransitionEvent) {
      const state = active?.selected
      if (event.persisted || !onHelp() || !state) return
      const { chatId, sectionId, draft: text } = state
      const photos = state.photos.flatMap(photo => photo.file ? [photo.file] : [])
      try {
        sessionStorage.setItem(key, JSON.stringify({
          generation, chatId, sectionId, text, photos, voiceDraftId: state.voice.draftId, pendingId: state.pending?.clientId,
        }))
      }
      catch { /* Вкладка без хранилища. */ }
    }
    onMounted(() => window.addEventListener('pagehide', save))
    onBeforeUnmount(() => window.removeEventListener('pagehide', save))
  }

  function acknowledge(state: ChatView) {
    state.pending = undefined
    state.sendError = ''
    submissions.delete(state)
    savePendingSubmissions(generation, storage, submissions)
  }

  function reopen(state: ChatView) {
    invalidateTargets(state)
    return refresh(state)
  }

  function activate(area: ChatArea) {
    active = area
    void refreshArea(area)
    if (area.selected?.chatId) void reopen(area.selected)
  }

  function editPending(state: ChatView) {
    const request = state.pending
    if (!request || state.sending || hasChatDraft(state)) return
    editDraft(state, request.text)
    state.photos = (request.photos ?? []).map(file => ({ id: file.id, name: file.name, file }))
    state.voice.draftId = request.voiceDraftId
    acknowledge(state)
  }

  async function send(state: ChatView, text?: string, retryOf?: MessageItem) {
    if (state.archived || state.sending || (text !== undefined && state.pending)) return
    if (text !== undefined) {
      const photos = retryOf ? retryOf.photos ?? [] : state.photos.flatMap(photo => photo.file ? [photo.file] : [])
      if (!retryOf && (photos.length !== state.photos.length || state.voice.status !== 'idle' || state.voice.audio || (!text && !photos.length))) return
      state.pending = {
        text, clientId: retryOf ? `retry:${retryOf.id}` : newClientId(), chatId: state.chatId, sectionId: state.sectionId,
        ...(photos.length && { photos }),
        ...(!retryOf && photos.length && { fileIds: photos.map(photo => photo.id) }),
        ...(!retryOf && state.voice.draftId && { voiceDraftId: state.voice.draftId }),
      }
      sentHere.add(state.pending)
      opening = connected.value && !retryOf ? { clientId: state.pending.clientId, state } : undefined
      if (!retryOf) {
        editDraft(state, '')
        state.photos = []
        state.photoError = ''
        state.voice = { status: 'idle', error: '' }
      }
      submissions.add(state)
      savePendingSubmissions(generation, storage, submissions)
    }
    const request = state.pending
    if (!request) return
    state.sending = true
    state.sendError = ''
    try {
      const { clientId, text, fileIds, voiceDraftId, chatId: requestedChat, sectionId } = request
      const { chatId } = await api<{ id: string, chatId: string }>('/messages', {
        method: 'POST', body: { clientId, text, chatId: requestedChat, sectionId, fileIds, voiceDraftId },
        notifySelf: !sentHere.has(request),
      })
      if (!lifetime.alive) return
      const area = areaFor(state.sectionId)
      const resolved = state.chatId ? state : attach(state, chatId, area)
      acknowledge(state)
      void refreshArea(area)
      await refresh(resolved)
    }
    catch (e) {
      if (lifetime.alive && state.pending) {
        state.sendError = e instanceof RequestError ? e.message : 'Нет подтверждения доставки. Можно повторить отправку.'
      }
    }
    finally { state.sending = false }
  }

  function queueChange(change: DataChange) {
    // Несколько шагов одного плана или серии правок требуют только одного чтения.
    updates.push(change)
    updateTimer ??= setTimeout(() => {
      updateTimer = undefined
      if (document.visibilityState === 'visible') onChanged(updates.splice(0))
    }, 90)
  }

  function dispatch(event: ChatEvent) {
    if (document.hidden) return
    const state = event.chatId ? chats.get(event.chatId) : undefined
    if (event.type === 'data_changed') {
      const selected = active?.selected
      const own = event.windowId === windowId
      const turn = !!event.messageId && !!event.chatId
      const local = own && turn && !!selected && (selected.chatId === event.chatId
        || (!selected.chatId && !!event.clientId && selected.pending?.clientId === event.clientId))
      highlightChange(event.change, local)
      if (selected && invalidateTargets(selected, event.change) && selected !== state) void refresh(selected)
      if (own && !turn) return
      queueChange(event.change)
      if (!event.chatId && active && event.change.targets.includes('chats')) {
        void refreshArea(active)
        if (active.selected) void refresh(active.selected)
      }
    }
    // В журнал попадают только завершённые ходы, включая ответы без изменений.
    if (event.type === 'done') queueChange({ targets: ['chats'] })
    if (event.type === 'accepted' || event.type === 'done') {
      const area = state ? areaFor(state.sectionId) : active
      if (area) void refreshArea(area)
    }
    if (state) update(state, event)
    if (event.type === 'done' && event.windowId === windowId && opening && opening.clientId === event.clientId) {
      const current = opening.state
      cancelOpening()
      if (event.status === 'done' && event.target?.open && active?.selected === current
        && (!current.chatId || current.chatId === event.chatId)) openTarget(event.target)
    }
  }

  async function ready(event: MessageEvent<string>, isCurrent: () => boolean) {
    if ((JSON.parse(event.data).generation ?? 'initial') !== generation) {
      disconnect()
      return window.location.reload()
    }
    connected.value = true
    refreshAccount()
    if (document.hidden) return
    // Пока читаются чаты, может начаться другая отправка, даже с тем же retry:<id>.
    const pending = Array.from(submissions, state => ({ state, request: state.pending }))
    // Подписка уже действует. Даже после перезапуска процесса обычные чтения
    // покрывают весь разрыв, не требуя хранить или воспроизводить события.
    onChanged()
    const areasToRefresh = new Set(pending.map(({ state }) => areaFor(state.sectionId)))
    if (active) areasToRefresh.add(active)
    if (active?.selected) invalidateTargets(active.selected)
    const resume = [...chats.values()].filter(state =>
      state === active?.selected || state.pending || state.items.some(item => item.status === 'processing' || needsRefresh(item)))
    await Promise.all([...resume.map(refresh), ...[...areasToRefresh].map(refreshArea)])
    if (!isCurrent()) return
    for (const { state, request } of pending) {
      if (request && submissions.has(state) && state.pending === request) void send(state)
    }
  }

  function onStreamEvent(update: ChatStreamEvent) {
    if (update.type === 'disconnect') {
      cancelOpening()
      clearTimeout(updateTimer)
      updates.length = 0
      updateTimer = undefined
      return
    }
    if (update.type === 'error') {
      refreshAccount()
      return
    }
    const { event, isCurrent } = update
    if (event.type === 'restored') {
      const result = JSON.parse(event.data)
      if (!isCurrent() || result.generation === generation) return
      disconnect()
      // Событие может прийти до ответа на POST. «Отменить» показываем только инициатору.
      if (result.windowId !== windowId) window.location.reload()
      else afterRestore(result, storage.key('restored'))
      return
    }
    if (!isCurrent()) return
    if (event.type === 'account') refreshAccount()
    else if (event.type === 'ready') void ready(event, isCurrent)
    else dispatch(JSON.parse(event.data))
  }

  onBeforeUnmount(() => { lifetime.alive = false })

  return {
    connected, areaFor, activate, keepHelpChat, create, openChat, select, changeChat, refreshArea, refresh, loadMore, send, editPending, cancelOpening,
    editDraft, prefillDraft, confirmProposal, decideRule, ruleDecisions, decidePhoto, photoDecisions,
  }
}
