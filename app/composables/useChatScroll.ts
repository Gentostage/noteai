import type { MessageItem } from '#shared/chat'
import type { ChatView } from './useChatAreas'

export function useChatScroll(
  props: { state?: ChatView, collapsed: boolean, loadMore: (state: ChatView) => Promise<void> },
  list: Readonly<Ref<HTMLElement | null>>, lastMessage: ComputedRef<MessageItem | undefined>,
) {
  const anchors = new Map<string, { id: string, offset: number }>()

  function readScroll(event: Event) {
    const box = list.value
    const state = props.state
    if (state && box && event.currentTarget === box && box.clientHeight && !state.loadingMore && !props.collapsed) {
      state.scrollTop = box.scrollTop
      state.follow = box.scrollHeight - box.clientHeight - box.scrollTop < 65
    }
  }

  function toBottom() {
    const state = props.state
    if (!state) return
    state.follow = true
    const box = list.value
    if (box?.clientHeight) {
      box.scrollTop = box.scrollHeight
      state.scrollTop = box.scrollTop
    }
  }

  watch(list, (box, _previous, onCleanup) => {
    if (!box) return
    const observer = new ResizeObserver(() => {
      const state = props.state
      if (state?.follow && !state.loadingMore && !anchors.has(state.key) && !props.collapsed) toBottom()
    })
    observer.observe(box)
    onCleanup(() => observer.disconnect())
  }, { flush: 'post' })

  function messageOffset(box: HTMLElement, id: string) {
    const message = box.querySelector(`[data-message-id="${CSS.escape(id)}"]`)
    if (message) return message.getBoundingClientRect().top - box.getBoundingClientRect().top
  }

  function restoreScroll() {
    const state = props.state
    const box = list.value
    if (!state || !box || !box.clientHeight || props.collapsed) return
    const anchor = anchors.get(state.key)
    if (anchor && !state.loadingMore) {
      anchors.delete(state.key)
      const offset = messageOffset(box, anchor.id)
      if (offset !== undefined) {
        box.scrollTop += offset - anchor.offset
        state.scrollTop = box.scrollTop
        return
      }
    }
    if (state.follow) toBottom()
    else box.scrollTop = state.scrollTop
  }

  // При возврате из другой области на телефоне одновременно меняется список
  // и завершается v-show у его предка. До конца обновления высота ещё нулевая.
  watch([() => props.state?.key, () => props.collapsed], () => nextTick(restoreScroll))
  watch([
    () => lastMessage.value?.id, () => lastMessage.value?.text,
    () => lastMessage.value?.changes.length, () => lastMessage.value?.steps.length,
    () => lastMessage.value?.outcome?.label, () => lastMessage.value?.transitions, () => lastMessage.value?.targets, () => lastMessage.value?.proposal,
    () => lastMessage.value?.needsNewChat, () => lastMessage.value?.ruleSuggestion?.status, () => lastMessage.value?.photoPlan,
    () => props.state?.pending,
  ], () => {
    if (props.state?.follow && !props.state.loadingMore && !anchors.has(props.state.key)) toBottom()
  }, { flush: 'post' })

  async function earlier() {
    const box = list.value
    const state = props.state
    const id = state?.items[0]?.id
    if (!box || !state || !id || state.loadingMore) return
    const offset = messageOffset(box, id)
    if (offset !== undefined) anchors.set(state.key, { id, offset })
    await props.loadMore(state)
    await nextTick()
    if (state === props.state && !props.collapsed) restoreScroll()
  }

  return { readScroll, toBottom, earlier }
}
