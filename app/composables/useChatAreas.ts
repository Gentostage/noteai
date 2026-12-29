import type { ChatEvent, ChatItem, MessageItem } from '#shared/chat'
import type { Submission } from '../utils/chatSubmissions'
import type { DraftPhoto } from './useChatPhotos'
import type { VoiceDraft } from './useChatVoice'
import type { useNoteApi } from './useNoteApi'

type ChatChange = { title: string } | { archived: true }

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

export function useChatAreas(api: ReturnType<typeof useNoteApi>, lifetime: { alive: boolean }, refresh: (state: ChatView) => Promise<void>) {
  const chats = new Map<string, ChatView>()
  const areas = new Map<string | null, ChatArea>()
  const pendingDrafts = new Map<ChatArea, string>()
  const suggestedDrafts = new WeakSet<ChatView>()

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
      if (!lifetime.alive || current !== area.request) return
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
      if (lifetime.alive && current === area.request) area.error = 'Не удалось загрузить список чатов.'
    }
  }

  async function changeChat(item: ChatItem, change: ChatChange) {
    await api('/chats', { method: 'PATCH', body: { chatId: item.id, ...change } })
    if (!lifetime.alive) return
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

  return { chats, areaFor, makeChat, chatFor, editDraft, prefillDraft, select, create, openChat, refreshArea, changeChat, attach }
}
