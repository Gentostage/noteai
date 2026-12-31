import type { ChatEvent, MessageItem, MessagePage, PhotoPlan } from '#shared/chat'
import type { DataChange } from '#shared/live'
import type { ChatView } from './useChatAreas'
import { RequestError, type useNoteApi } from './useNoteApi'

export type RuleDecision = 'accept' | 'decline'

export function useChatMessages(
  api: ReturnType<typeof useNoteApi>,
  lifetime: { alive: boolean },
  acknowledge: (state: ChatView) => void,
  onChanged: (changes?: DataChange[]) => void,
) {
  const toast = useToast()
  const ruleDecisions = reactive(new Set<string>())
  const photoDecisions = reactive(new Set<string>())
  const unrefreshedDecisions = new Set<string>()
  const staleTargets = new WeakSet<MessageItem>()

  function invalidateTargets(state: ChatView, change?: DataChange) {
    let found = false
    for (const item of state.items) {
      if (!item.targets?.some(target => !change || (target.kind === 'entry'
        ? (change.targets.includes('notes') || change.targets.includes('planner') || change.targets.includes('boards'))
          && (!change.entryIds || change.entryIds.includes(target.id))
        : change.targets.includes('catalog')))) continue
      staleTargets.add(item)
      found = true
    }
    return found
  }

  function needsRefresh(item: MessageItem) {
    return staleTargets.has(item) || item.ruleSuggestion?.status === 'pending' || unrefreshedDecisions.has(item.id)
      || item.photoPlan?.status === 'pending'
      || item.proposal?.parts.some(part => part.status === 'pending' || part.status === 'processing')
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
      if (!lifetime.alive || current !== state.request) return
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
      // Названия и решения по карточкам меняются и в загруженной части истории.
      // Забираем соседние ответы одним диапазоном, даже если в каждом одна и та же ссылка.
      if (first !== undefined && state.items[0]!.position < first) {
        const earlier = state.items.filter(item => item.position < first && item.role === 'assistant')
        const requests: Promise<MessagePage>[] = []
        for (let i = 0; i < earlier.length; i += 50) {
          const batch = earlier.slice(i, i + 50)
          const start = batch.findIndex(needsRefresh)
          if (start < 0) continue
          const end = batch.findLastIndex(needsRefresh)
          requests.push(api<MessagePage>(messageQuery(chatId, batch[end]!.position, end - start + 1)))
        }
        const pages = await Promise.all(requests)
        if (!lifetime.alive || current !== state.request) return
        const latest = new Map(pages.flatMap(result => result.items.map(item => [item.id, item] as const)))
        for (const item of earlier) {
          const updated = latest.get(item.id)
          if (updated) {
            staleTargets.delete(item)
            item.targets = updated.targets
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
      if (lifetime.alive && current === state.request) state.loadError = 'Не удалось загрузить переписку.'
    }
  }

  async function loadMore(state: ChatView) {
    if (!state.chatId || state.before === null || state.loadingMore) return
    const cursor = state.before
    const current = state.request
    state.loadingMore = true
    try {
      const page = await api<MessagePage>(messageQuery(state.chatId, cursor))
      if (!lifetime.alive || state.before !== cursor) return
      const existing = new Set(state.items.map(item => item.id))
      state.items.unshift(...page.items.filter(item => !existing.has(item.id)))
      state.before = page.nextBefore
      state.loadError = ''
      if (current !== state.request && page.items.some(needsRefresh)) void refresh(state)
    }
    catch { state.loadError = 'Не удалось загрузить предыдущие сообщения.' }
    finally { state.loadingMore = false }
  }

  async function confirmProposal(state: ChatView, proposalId: string) {
    try { await api('/proposals/confirm', { method: 'POST', body: { proposalId } }) }
    finally { if (lifetime.alive) await refresh(state) }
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
      if (lifetime.alive) toast.add({ title: error instanceof RequestError ? error.message : 'Не удалось сохранить решение. Повторите попытку.', color: 'error' })
    }
    finally {
      if (lifetime.alive) {
        await refresh(state)
        if (lifetime.alive && (status ?? state.items.find(item => item.photoPlan?.id === id)?.photoPlan?.status) === 'accepted') onChanged()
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
      if (!lifetime.alive) return
      const suggestion = state.items.find(message => message.id === messageId)?.ruleSuggestion
      if (suggestion?.status === 'pending') {
        unrefreshedDecisions.add(messageId)
        suggestion.status = decision === 'accept' ? 'accepted' : 'declined'
      }
    }
    catch {
      if (lifetime.alive) toast.add({ title: 'Не удалось сохранить решение', color: 'error' })
    }
    finally {
      if (lifetime.alive) await refresh(state)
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

  return { refresh, loadMore, update, needsRefresh, invalidateTargets, confirmProposal, decideRule, ruleDecisions, decidePhoto, photoDecisions }
}
