import type { ChatEvent, ChatItem, MessageItem, MessagePage, PhotoPlan } from '#shared/chat'
import type { FileInfo } from '#shared/files'
import type { DataChange } from '#shared/live'
import type { DraftPhoto } from './useChatPhotos'
import type { VoiceDraft } from './useChatVoice'
import { RequestError } from './useNoteApi'

type Submission = {
  clientId: string
  text: string
  chatId?: string | null
  sectionId: string | null
  photos?: FileInfo[]
  fileIds?: string[]
  voiceDraftId?: string
}

type ChatChange = { title: string } | { archived: true }
export type RuleDecision = 'accept' | 'decline'

export type ChatView = {
  key: string
  chatId: string | null
  sectionId: string | null
  details: ChatItem | null
  draft: string
  photos: DraftPhoto[]
  photoError: string
  voice: VoiceDraft
  scrollTop: number
  follow: boolean
  items: MessageItem[]
  before: number | null
  loaded: boolean
  loadingMore: boolean
  loadError: string
  pending?: Submission
  sending: boolean
  sendError: string
  archived: boolean
  early: ChatEvent[]
  request: number
}

export type ChatArea = {
  sectionId: string | null
  selected?: ChatView
  items: ChatItem[]
  drafts: ChatView[]
  loaded: boolean
  error: string
  request: number
}

export function hasChatDraft(state: ChatView) {
  return !!(state.draft.trim() || state.photos.length || state.voice.audio || state.voice.status !== 'idle')
}

function persisted(generation: string, storage: ReturnType<typeof useAccountStorage>): Submission[] {
  try {
    const saved = sessionStorage.getItem(storage.key('pending-chats'))
    const legacy = !saved && storage.legacy
    const envelope = saved ? JSON.parse(saved) ?? {} : {}
    const storedGeneration = legacy ? sessionStorage.getItem('noteai:pending-generation') ?? 'initial' : envelope.generation
    if (storedGeneration !== generation) return []
    const data: unknown = legacy ? JSON.parse(sessionStorage.getItem('noteai:pending-chats') ?? '[]') : envelope.items
    const stored = Array.isArray(data) ? data.filter((item): item is Submission =>
      item && typeof item.clientId === 'string' && typeof item.text === 'string'
      && (item.chatId == null || typeof item.chatId === 'string')
      && (item.sectionId === null || typeof item.sectionId === 'string')) : []
    const previous = legacy ? JSON.parse(sessionStorage.getItem('noteai:pending') ?? 'null') : null
    if (typeof previous?.clientId === 'string' && typeof previous.text === 'string'
      && !stored.some(item => item.clientId === previous.clientId)) {
      // Прежняя отправка без chatId продолжает основной чат через совместимый API.
      stored.push({ clientId: previous.clientId, text: previous.text, sectionId: null })
    }
    return stored
  }
  catch { return [] }
}

export function forgetPending(storage: ReturnType<typeof useAccountStorage>) {
  try {
    sessionStorage.removeItem(storage.key('pending-chats'))
    if (storage.legacy) {
      sessionStorage.removeItem('noteai:pending-chats')
      sessionStorage.removeItem('noteai:pending-generation')
      sessionStorage.removeItem('noteai:pending')
    }
  }
  catch { /* Хранилище недоступно. */ }
}

export function useNoteChat(onChanged: (changes?: DataChange[]) => void, reminders: {
  enabled: Readonly<Ref<boolean>>, refresh: () => void,
}, refreshAccount: () => void, highlightChange: (change: DataChange, local: boolean) => void) {
  const api = useNoteApi()
  const windowId = useWindowId()
  const generation = useSession().value!.generation
  const storage = useAccountStorage()
  const toast = useToast()
  const url = useAccountResourceUrl()(useRuntimeConfig().public.apiBase.replace(/\/$/, '') + '/events')
  const connected = ref(false)
  const chats = new Map<string, ChatView>()
  const areas = new Map<string | null, ChatArea>()
  const pendingDrafts = new Map<ChatArea, string>()
  const suggestedDrafts = new WeakSet<ChatView>()
  const submissions = new Set<ChatView>()
  const sentHere = new WeakSet<Submission>()
  const ruleDecisions = reactive(new Set<string>())
  const photoDecisions = reactive(new Set<string>())
  const unrefreshedDecisions = new Set<string>()
  let active: ChatArea | undefined
  let alive = true
  let stream: EventSource | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined
  let updateTimer: ReturnType<typeof setTimeout> | undefined
  const updates: DataChange[] = []

  function needsDecisionRefresh(item: MessageItem) {
    return item.ruleSuggestion?.status === 'pending' || unrefreshedDecisions.has(item.id)
      || item.photoPlan?.status === 'pending'
      || item.proposal?.parts.some(part => part.status === 'pending' || part.status === 'processing')
  }

  function areaFor(sectionId: string | null): ChatArea {
    let area = areas.get(sectionId)
    if (!area) {
      area = reactive({ sectionId, items: [], drafts: [], loaded: false, error: '', request: 0 })
      areas.set(sectionId, area)
    }
    return area
  }

  function makeChat(sectionId: string | null, chatId: string | null = null): ChatView {
    return reactive({
      key: chatId ?? newClientId(), chatId, sectionId, details: null, draft: '', scrollTop: 0, follow: true,
      photos: [], photoError: '', voice: { status: 'idle', error: '' },
      items: [], before: null, loaded: chatId === null, loadingMore: false, loadError: '',
      sending: false, sendError: '', archived: false, early: [], request: 0,
    })
  }

  function chatFor(sectionId: string | null, chatId: string): ChatView {
    let state = chats.get(chatId)
    if (!state) {
      state = makeChat(sectionId, chatId)
      chats.set(chatId, state)
    }
    return state
  }

  for (const pending of persisted(generation, storage)) {
    const { chatId, sectionId } = pending
    const state = chatId ? chatFor(sectionId, chatId) : makeChat(sectionId)
    state.pending = pending
    submissions.add(state)
    if (!chatId) areaFor(sectionId).drafts.push(state)
  }

  function savePending() {
    try {
      sessionStorage.setItem(storage.key('pending-chats'), JSON.stringify({ generation, items: [...submissions].map(state => state.pending) }))
    }
    catch { /* Запросы остаются в памяти вкладки. */ }
  }

  function acknowledge(state: ChatView) {
    state.pending = undefined
    state.sendError = ''
    submissions.delete(state)
    savePending()
  }

  function editDraft(state: ChatView, text: string) {
    state.draft = text
    suggestedDrafts.delete(state)
  }

  function prefillDraft(area: ChatArea, text: string) {
    if (!text.trim()) return
    const state = area.selected
    if (!state) {
      // Первый вход в область должен восстановить её последний чат по истории.
      pendingDrafts.set(area, text)
    }
    else if (!state.draft) {
      state.draft = text
      suggestedDrafts.add(state)
    }
  }

  function select(area: ChatArea, state: ChatView) {
    const previous = area.selected
    if (previous && !previous.chatId && !hasChatDraft(previous) && !previous.pending && previous !== state) {
      area.drafts = area.drafts.filter(draft => draft !== previous)
    }
    area.selected = state
    const text = pendingDrafts.get(area)
    if (text !== undefined) {
      pendingDrafts.delete(area)
      prefillDraft(area, text)
    }
    if (state.chatId) void refresh(state)
  }

  function create(area: ChatArea) {
    if (area.selected && !area.selected.chatId && !hasChatDraft(area.selected) && !area.selected.pending) return
    const state = makeChat(area.sectionId)
    area.drafts.push(state)
    select(area, state)
  }

  function openChat(area: ChatArea, chatId: string, details?: ChatItem) {
    const state = chatFor(area.sectionId, chatId)
    if (details) state.details = details
    select(area, state)
  }

  async function refreshArea(area: ChatArea) {
    const current = ++area.request
    try {
      const query = area.sectionId === null ? '' : '?' + new URLSearchParams({ sectionId: area.sectionId })
      const { items } = await api<{ items: ChatItem[] }>('/chats' + query)
      if (!alive || current !== area.request) return
      area.items = items
      area.loaded = true
      area.error = ''
      const available = new Map(items.map(item => [item.id, item]))
      for (const [id, state] of chats) {
        if (state.sectionId !== area.sectionId) continue
        const item = available.get(id)
        state.archived = !item
        if (item) state.details = item
      }
      if (!area.selected) {
        if (items[0]) openChat(area, items[0].id, items[0])
        else if (area.drafts.at(-1)) select(area, area.drafts.at(-1)!)
        else create(area)
      }
      else if (area.selected.chatId && !items.some(item => item.id === area.selected?.chatId)) {
        create(area)
      }
    }
    catch {
      if (alive && current === area.request) area.error = 'Не удалось загрузить список чатов.'
    }
  }

  function activate(area: ChatArea) {
    active = area
    void refreshArea(area)
    if (area.selected?.chatId) void refresh(area.selected)
  }

  async function changeChat(item: ChatItem, change: ChatChange) {
    await api('/chats', { method: 'PATCH', body: { chatId: item.id, ...change } })
    if (!alive) return
    const area = areaFor(item.sectionId)
    if ('archived' in change) {
      area.items = area.items.filter(chat => chat.id !== item.id)
      const state = chats.get(item.id)
      if (state) state.archived = true
      if (area.selected?.chatId === item.id) create(area)
    }
    else {
      area.items = area.items.map(chat => chat.id === item.id ? { ...chat, title: change.title } : chat)
      const state = chats.get(item.id)
      if (state?.details) {
        state.details = { ...state.details, title: change.title }
        void refresh(state)
      }
    }
    void refreshArea(area)
  }

  function messageQuery(chatId: string, before?: number, limit?: number) {
    const query = new URLSearchParams({ chatId })
    if (before !== undefined) query.set('before', String(before))
    if (limit !== undefined) query.set('limit', String(limit))
    return '/messages?' + query
  }

  async function refresh(state: ChatView) {
    const chatId = state.chatId
    if (!chatId) return
    const current = ++state.request
    try {
      const page = await api<MessagePage>(messageQuery(chatId))
      if (!alive || current !== state.request) return
      if (page.chat) state.details = page.chat
      const previous = new Map(state.items.map(item => [item.id, item]))
      // GET и SSE могут прийти в любом порядке. Не отбрасываем текст, полученный в пути.
      for (const item of page.items) {
        if (item.ruleSuggestion?.status !== 'pending') unrefreshedDecisions.delete(item.id)
        const old = previous.get(item.id)
        if (old && item.status === 'processing') {
          if (old.text.length > item.text.length) item.text = old.text
          if (old.steps.length > item.steps.length) item.steps = old.steps
        }
        previous.set(item.id, item)
      }
      const first = page.items[0]?.position
      if (!state.items.length || first === undefined || !state.items.some(item => item.position >= first)) {
        state.items = page.items
        state.before = page.nextBefore
      }
      else state.items = Array.from(previous.values()).sort((a, b) => a.position - b.position)
      if (state.pending && page.items.some(item => item.clientId === state.pending?.clientId)) acknowledge(state)
      state.loadError = ''
      state.loaded = true
      for (const event of state.early.splice(0)) update(state, event)
      // Предложение и итог его хода могут находиться на предыдущей странице.
      const earlier = first === undefined ? [] : state.items.filter(item => item.position < first && needsDecisionRefresh(item))
      if (earlier.length) {
        const pages = await Promise.all(earlier.map(item => api<MessagePage>(messageQuery(chatId, item.position, 1))))
        if (!alive || current !== state.request) return
        const latest = new Map(pages.flatMap(result => result.items.map(item => [item.id, item] as const)))
        for (const item of earlier) {
          const updated = latest.get(item.id)
          if (updated) {
            if (updated.ruleSuggestion?.status !== 'pending') unrefreshedDecisions.delete(item.id)
            item.proposal = updated.proposal
            item.ruleSuggestion = updated.ruleSuggestion
            item.photoPlan = updated.photoPlan
            item.outcome = updated.outcome
            item.changes = updated.changes
            item.undo = updated.undo
          }
        }
      }
    }
    catch {
      if (alive && current === state.request) state.loadError = 'Не удалось загрузить переписку.'
    }
  }

  async function loadMore(state: ChatView) {
    if (!state.chatId || state.before === null || state.loadingMore) return
    const cursor = state.before
    const current = state.request
    state.loadingMore = true
    try {
      const page = await api<MessagePage>(messageQuery(state.chatId, cursor))
      if (!alive || state.before !== cursor) return
      const existing = new Set(state.items.map(item => item.id))
      state.items.unshift(...page.items.filter(item => !existing.has(item.id)))
      state.before = page.nextBefore
      state.loadError = ''
      if (current !== state.request && page.items.some(needsDecisionRefresh)) void refresh(state)
    }
    catch { state.loadError = 'Не удалось загрузить предыдущие сообщения.' }
    finally { state.loadingMore = false }
  }

  function attach(state: ChatView, chatId: string, area: ChatArea): ChatView {
    const existing = chats.get(chatId)
    if (existing && existing !== state) {
      // Список мог открыть чат до получения потерянного или повторного подтверждения POST.
      if (!hasChatDraft(state) && hasChatDraft(existing)) {
        if (area.selected === state) area.selected = existing
        area.drafts = area.drafts.filter(draft => draft !== state)
        return existing
      }
      state.details = existing.details
      state.items = existing.items
      state.before = existing.before
      // При объединении двух представлений пользовательский текст важнее подсказки перехода.
      if (!state.draft || (suggestedDrafts.has(state) && existing.draft && !suggestedDrafts.has(existing))) {
        editDraft(state, existing.draft)
        if (suggestedDrafts.has(existing)) suggestedDrafts.add(state)
      }
      if (area.selected === existing) {
        state.scrollTop = existing.scrollTop
        state.follow = existing.follow
        area.selected = state
      }
    }
    state.chatId = chatId
    chats.set(chatId, state)
    area.drafts = area.drafts.filter(draft => draft !== state)
    return state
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
      if (!retryOf) {
        editDraft(state, '')
        state.photos = []
        state.photoError = ''
        state.voice = { status: 'idle', error: '' }
      }
      submissions.add(state)
      savePending()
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
      if (!alive) return
      const area = areaFor(state.sectionId)
      const resolved = state.chatId ? state : attach(state, chatId, area)
      acknowledge(state)
      void refreshArea(area)
      await refresh(resolved)
    }
    catch (e) {
      if (alive && state.pending) {
        state.sendError = e instanceof RequestError ? e.message : 'Нет подтверждения доставки. Можно повторить отправку.'
      }
    }
    finally { state.sending = false }
  }

  async function confirmProposal(state: ChatView, proposalId: string) {
    try { await api('/proposals/confirm', { method: 'POST', body: { proposalId } }) }
    finally { if (alive) await refresh(state) }
  }

  async function decidePhoto(state: ChatView, id: string, decision: RuleDecision) {
    if (!state.items.some(item => item.photoPlan?.id === id && item.photoPlan.status === 'pending') || photoDecisions.has(id)) return
    photoDecisions.add(id)
    let status: PhotoPlan['status'] | undefined
    try {
      const result = await api<{ status: PhotoPlan['status'] }>('/photo-plans', {
        method: 'POST', body: { id, decision },
      })
      status = result.status
    }
    catch (error) {
      if (alive) toast.add({ title: error instanceof RequestError ? error.message : 'Не удалось сохранить решение. Повторите попытку.', color: 'error' })
    }
    finally {
      if (alive) {
        await refresh(state)
        if (alive && (status ?? state.items.find(item => item.photoPlan?.id === id)?.photoPlan?.status) === 'accepted') onChanged()
      }
      photoDecisions.delete(id)
    }
  }

  async function decideRule(state: ChatView, messageId: string, decision: RuleDecision) {
    const item = state.items.find(message => message.id === messageId)
    if (item?.ruleSuggestion?.status !== 'pending' || ruleDecisions.has(messageId)) return
    ruleDecisions.add(messageId)
    try {
      await api('/notes/suggestion', { method: 'POST', body: { messageId, decision } })
      if (decision === 'accept') onChanged([{ targets: ['memory'] }])
      if (!alive) return
      const suggestion = state.items.find(message => message.id === messageId)?.ruleSuggestion
      if (suggestion?.status === 'pending') {
        unrefreshedDecisions.add(messageId)
        suggestion.status = decision === 'accept' ? 'accepted' : 'declined'
      }
    }
    catch {
      if (alive) toast.add({ title: 'Не удалось сохранить решение', color: 'error' })
    }
    finally {
      if (alive) await refresh(state)
      ruleDecisions.delete(messageId)
    }
  }

  function update(state: ChatView, event: ChatEvent) {
    if (event.type === 'data_changed' || event.type === 'accepted') {
      void refresh(state)
      return
    }
    const reply = state.items.find(item => item.replyTo === event.messageId)
    if (event.type === 'done') {
      if (reply) {
        reply.text = event.text
        reply.status = event.status
      }
      void refresh(state)
      return
    }
    if (!reply) {
      // Первые фрагменты могут опередить запрос пары вопрос/ответ.
      state.early.push(event)
      return
    }
    if (reply.status !== 'processing') return
    if (event.type === 'text') {
      if (reply.text.length === event.offset) reply.text += event.delta
      else if (reply.text.length < event.offset) void refresh(state)
    }
    else if (reply.steps.length === event.index) reply.steps.push(event.step)
    else if (reply.steps.length < event.index) void refresh(state)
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
    if (document.hidden) {
      if (event.type === 'data_changed' && event.change.targets.some(t => t === 'planner' || t === 'reminders')) reminders.refresh()
      return
    }
    const state = event.chatId ? chats.get(event.chatId) : undefined
    if (event.type === 'data_changed') {
      const selected = active?.selected
      const own = event.windowId === windowId
      const turn = !!event.messageId && !!event.chatId
      const local = own && turn && !!selected && (selected.chatId === event.chatId
        || (!selected.chatId && !!event.clientId && selected.pending?.clientId === event.clientId))
      highlightChange(event.change, local)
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
  }

  function disconnect() {
    clearTimeout(reconnectTimer)
    clearTimeout(heartbeatTimer)
    clearTimeout(updateTimer)
    updates.length = 0
    updateTimer = undefined
    stream?.close()
    stream = undefined
    connected.value = false
  }

  function connect() {
    disconnect()
    if (!alive || !navigator.onLine || (document.hidden && !reminders.enabled.value)) return
    const source = new EventSource(url, { withCredentials: true })
    stream = source
    function heartbeat() {
      if (source !== stream) return
      clearTimeout(heartbeatTimer)
      // После сна ОС соединение иногда остаётся формально открытым.
      heartbeatTimer = setTimeout(connect, 45_000)
    }
    heartbeat()
    source.addEventListener('heartbeat', heartbeat)
    source.addEventListener('account', () => { if (source === stream) refreshAccount() })
    source.addEventListener('restored', (event) => {
      const update = JSON.parse(event.data)
      if (source !== stream || update.generation === generation) return
      disconnect()
      // Событие может прийти до ответа на POST. «Отменить» показываем только инициатору.
      if (update.windowId !== windowId) window.location.reload()
      else afterRestore(update, storage.key('restored'))
    })
    source.addEventListener('ready', async (event) => {
      if (source !== stream) return
      if ((JSON.parse(event.data).generation ?? 'initial') !== generation) {
        disconnect()
        return window.location.reload()
      }
      connected.value = true
      refreshAccount()
      if (document.hidden) return reminders.refresh()
      // Подписка уже действует. Даже после перезапуска процесса обычные чтения
      // покрывают весь разрыв, не требуя хранить или воспроизводить события.
      onChanged()
      const areasToRefresh = new Set([...submissions].map(state => areaFor(state.sectionId)))
      if (active) areasToRefresh.add(active)
      const resume = [...chats.values()].filter(state =>
        state === active?.selected || state.pending || state.items.some(item => item.status === 'processing' || needsDecisionRefresh(item)))
      await Promise.all([...resume.map(refresh), ...[...areasToRefresh].map(refreshArea)])
      if (source === stream) for (const state of submissions) void send(state)
    })
    for (const type of ['accepted', 'step', 'text', 'done', 'data_changed']) {
      source.addEventListener(type, (event) => {
        if (source === stream) dispatch(JSON.parse((event as MessageEvent).data))
      })
    }
    source.onerror = () => {
      if (source !== stream) return
      disconnect()
      if (!navigator.onLine || (document.hidden && !reminders.enabled.value)) return
      // Обычное чтение обнаружит истечение сессии, EventSource не отдаёт HTTP-статус.
      refreshAccount()
      reconnectTimer = setTimeout(connect, 2000)
    }
  }

  function resume() {
    // В фоне подписка нужна только при включённых системных уведомлениях.
    // При возврате ready обновит также пропущенные части чата.
    if (!document.hidden) connect()
    else if (!reminders.enabled.value) disconnect()
    else if (!stream) connect()
  }
  watch(reminders.enabled, () => { if (document.hidden) resume() })
  function restore(event: PageTransitionEvent) { if (event.persisted) connect() }
  onMounted(() => {
    window.addEventListener('online', connect)
    window.addEventListener('offline', disconnect)
    window.addEventListener('pageshow', restore)
    window.addEventListener('pagehide', disconnect)
    document.addEventListener('visibilitychange', resume)
    connect()
  })
  onBeforeUnmount(() => {
    window.removeEventListener('online', connect)
    window.removeEventListener('offline', disconnect)
    window.removeEventListener('pageshow', restore)
    window.removeEventListener('pagehide', disconnect)
    document.removeEventListener('visibilitychange', resume)
    disconnect()
    alive = false
  })

  return {
    connected, areaFor, activate, create, openChat, select, changeChat, refreshArea, refresh, loadMore, send, editPending,
    editDraft, prefillDraft, confirmProposal, decideRule, ruleDecisions, decidePhoto, photoDecisions,
  }
}
