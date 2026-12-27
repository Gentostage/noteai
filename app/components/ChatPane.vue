<script setup lang="ts">
import type { ChatTransition, MessageItem } from '#shared/chat'
import type { SectionMeta } from '#shared/model'
import type { ChatView, RuleDecision } from '~/composables/useNoteChat'

const props = defineProps<{
  state?: ChatView
  connected: boolean
  collapsed: boolean
  canCollapse: boolean
  home?: boolean
  planner?: boolean
  notebook?: boolean
  sectionName?: string
  sections: SectionMeta[]
  example?: string
  areaError: string
  refreshArea: () => void
  refresh: (state: ChatView) => Promise<void>
  loadMore: (state: ChatView) => Promise<void>
  send: (state: ChatView, text?: string, retryOf?: string) => Promise<void>
  confirmProposal: (state: ChatView, proposalId: string) => Promise<void>
  decideRule: (state: ChatView, messageId: string, decision: RuleDecision) => Promise<void>
  ruleDecisions: ReadonlySet<string>
  acknowledge: (state: ChatView) => void
}>()
const emit = defineEmits<{
  reveal: [focus?: boolean], collapse: [], history: [opener: HTMLElement], create: [],
  openTransition: [target: ChatTransition & { name: string, chatId?: string }],
}>()
const draft = defineModel<string>('draft', { required: true })
const composer = useTemplateRef('composer')
const composerBox = useTemplateRef('composerBox')
const list = useTemplateRef('list')
const heading = useTemplateRef('heading')
const openButton = useTemplateRef('openButton')
const lastChanged = computed(() => props.state?.items.findLast(item => item.changes.length && item.status !== 'processing'))
const lastMessage = computed(() => props.state?.items.at(-1))
const lastReply = computed(() => props.state?.items.findLast(item => item.role === 'assistant'))
const sectionNames = computed(() => new Map(props.sections.map(section => [section.id, section.name])))
const replyNotice = ref('')
const anchors = new Map<string, { id: string, offset: number }>()
const title = computed(() => props.state?.details?.title ?? (props.planner ? 'Чат ежедневника'
  : props.notebook ? 'Чат заметок'
  : props.home ? 'Чат Главной' : props.sectionName ? 'Чат · ' + props.sectionName : 'Чат'))
const placeholder = computed(() => props.planner ? 'Запишите в ежедневник…'
  : props.notebook ? 'Запишите в заметки…'
  : props.sectionName ? `Запишите в «${props.sectionName}»…` : 'Спросите или настройте…')
const compactHome = computed(() => props.home && props.collapsed)
const homeNotice = computed(() => {
  if (props.state?.sendError) return 'Не удалось отправить'
  if (props.state?.pending || props.state?.sending || lastMessage.value?.status === 'processing') return 'Ассистент отвечает…'
  return replyNotice.value
})
watch([() => props.state?.key, compactHome], () => { replyNotice.value = '' })
watch([() => props.state?.key, () => props.state?.loaded, () => lastReply.value?.id, () => lastReply.value?.status],
  ([key, loaded, id, status], [previousKey, previousLoaded, previousId, previousStatus]) => {
    if (compactHome.value && loaded && previousLoaded && key === previousKey && id
      && (id !== previousId || status !== previousStatus) && status && status !== 'processing') {
      replyNotice.value = status === 'done' ? 'Есть ответ' : 'Ответ не получен'
    }
  })
const context = computed(() => {
  const details = props.state?.details
  if (!details) return ''
  const { tokens, unknown: unknownTokens } = details.totalTokens
  const { cost, unknown: unknownCost } = details.totalCost
  const totals = [
    tokens === null ? '' : (unknownTokens ? 'от ' : '') + formatTokens(tokens),
    cost === null ? '' : (unknownCost ? 'от ' : '') + formatUsd(cost),
  ].filter(Boolean).join(' · ')
  return totals ? totals + ' за чат' : ''
})

function readScroll(event: Event) {
  const box = list.value
  const state = props.state
  if (state && box && event.currentTarget === box && box.clientHeight && !state.loadingMore) {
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
    if (state?.follow && !state.loadingMore && !anchors.has(state.key)) toBottom()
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
  if (!state || !box || !box.clientHeight) return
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

watch([() => props.state?.key, () => props.collapsed], restoreScroll, { flush: 'post' })
watch([
  () => lastMessage.value?.id, () => lastMessage.value?.text,
  () => lastMessage.value?.changes.length, () => lastMessage.value?.steps.length,
  () => lastMessage.value?.outcome?.label, () => lastMessage.value?.transitions, () => lastMessage.value?.proposal,
  () => lastMessage.value?.needsNewChat, () => lastMessage.value?.ruleSuggestion?.status, () => props.state?.pending,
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

async function suggest(text: string) {
  if (!draft.value.trim()) draft.value = text
  await nextTick()
  composer.value?.textareaRef?.focus()
}

function focusHeading() { heading.value?.focus() }
function focusOpen() {
  if (props.home) composerBox.value?.focus({ preventScroll: true })
  else openButton.value?.$el.focus()
}
function revealFromComposer(event: FocusEvent) {
  if (compactHome.value && event.target instanceof HTMLTextAreaElement) emit('reveal')
}
defineExpose({ suggest, focusHeading, focusOpen })

function submit() {
  const state = props.state
  const text = draft.value.trim()
  if (!state || !text || state.pending || state.sending) return
  draft.value = ''
  toBottom()
  emit('reveal')
  void props.send(state, text)
}

function retry(message: MessageItem) {
  const state = props.state
  const original = state?.items.find(item => item.id === message.replyTo)
  if (!state || !original) return
  toBottom()
  void props.send(state, original.text, original.id)
}

function editPending() {
  const state = props.state
  if (!state?.pending || draft.value.trim() || state.sending) return
  const text = state.pending.text
  props.acknowledge(state)
  void suggest(text)
}

function refreshFeed() { if (props.state) void props.refresh(props.state) }
async function confirmProposalForChat(proposalId: string) {
  if (props.state) await props.confirmProposal(props.state, proposalId)
}

function decideRuleForChat(messageId: string, decision: RuleDecision) {
  if (props.state) void props.decideRule(props.state, messageId, decision)
}
</script>

<template>
  <section class="relative min-h-0 min-w-0 flex-col bg-default" aria-label="Чат с NoteAI" data-testid="chat-pane">
    <header
      v-if="!compactHome"
      class="mx-auto flex w-full max-w-[880px] shrink-0 flex-wrap items-center gap-x-1 px-4 lg:px-5"
      :class="collapsed ? 'h-11 pt-0.5' : 'min-h-16 py-2 lg:min-h-[76px]'"
    >
      <UButton
        v-if="canCollapse && !collapsed && !home" type="button" color="neutral" variant="ghost" icon="i-lucide-chevron-left"
        aria-label="К данным раздела" class="-ms-2 size-11 shrink-0 justify-center" @click="emit('collapse')"
      />
      <UButton
        v-if="collapsed" ref="openButton" type="button" color="neutral" variant="ghost" icon="i-lucide-message-circle"
        aria-label="Открыть чат" class="-ms-2 min-h-11 min-w-0 flex-1 justify-start" @click="emit('reveal', true)"
      >
        Чат
      </UButton>
      <div v-else class="min-w-0 flex-1">
        <h2
          ref="heading" tabindex="-1" class="truncate text-base font-semibold tracking-tight text-highlighted outline-none lg:text-lg"
          data-testid="chat-title" :title="title"
        >
          {{ title }}
        </h2>
      </div>
      <span data-testid="connection-status" role="status" class="shrink-0 text-[13px] text-muted" :class="{ 'sr-only': connected }">
        {{ connected ? 'На связи' : 'Нет связи' }}
      </span>
      <UButton
        type="button" color="neutral" variant="ghost" icon="i-lucide-history"
        aria-label="Прошлые чаты" title="Прошлые чаты" class="size-11 shrink-0 justify-center"
        @click="emit('history', $event.currentTarget as HTMLElement)"
      />
      <UButton
        type="button" color="neutral" variant="ghost" icon="i-lucide-plus"
        aria-label="Новый чат" title="Новый чат" class="size-11 shrink-0 justify-center"
        @click="emit('create')"
      />
      <UButton
        v-if="home" type="button" color="neutral" variant="ghost" class="home-close min-h-11 text-muted"
        aria-label="Закрыть" @click="emit('collapse')"
      >
        <UIcon name="i-lucide-x" aria-hidden="true" class="home-close-icon hidden size-5" />
        <span class="home-close-text">Закрыть</span>
      </UButton>
      <p
        v-if="context && !collapsed" data-testid="chat-context"
        class="-mt-2 basis-full text-[13px] leading-5 text-muted" :class="{ 'ps-10': canCollapse }"
      >
        {{ context }}
      </p>
    </header>

    <div
      v-show="!collapsed" :key="state?.key" ref="list" data-testid="chat-messages"
      class="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]"
      :class="{ 'fade-top': state && state.scrollTop > 1 }" @scroll.passive="readScroll"
    >
      <div class="mx-auto flex min-h-full w-full max-w-[880px] flex-col px-4 lg:px-5">
        <UAlert
          v-if="areaError && !state" color="error" variant="soft" :description="areaError"
          :actions="[{ label: 'Повторить', onClick: refreshArea }]"
        />
        <UAlert
          v-if="state?.loadError" color="error" variant="soft" :description="state.loadError"
          :actions="[{ label: 'Повторить', onClick: refreshFeed }]"
        />
        <div v-if="(!state && !areaError) || (state && !state.loaded && !state.loadError)" class="grid flex-1 place-content-center">
          <UIcon name="i-lucide-loader-circle" class="size-5 animate-spin text-muted" aria-label="Загрузка" />
        </div>
        <div v-if="state && (state.items.length || state.pending || state.before !== null)" class="space-y-5 py-5">
          <div v-if="state.before !== null" class="text-center">
            <UButton color="neutral" variant="link" class="text-muted" :loading="state.loadingMore" @click="earlier">
              Показать предыдущие
            </UButton>
          </div>
          <ChatBubble
            v-for="item in state.items" :key="item.id" :message="item" :retry-disabled="!!state.pending || state.sending"
            :last-changed="lastChanged?.id === item.id" :confirm-proposal="confirmProposalForChat"
            :rule-section-name="sectionNames.get(item.ruleSuggestion?.sectionId ?? '')" :deciding-rule="ruleDecisions.has(item.id)"
            @decide-rule="decideRuleForChat(item.id, $event)"
            @undone="refreshFeed" @retry="retry(item)" @open-transition="emit('openTransition', $event)"
          />
          <p v-if="state.pending" class="ms-auto max-w-[89%] rounded-[18px] bg-elevated px-4 py-3 wrap-anywhere whitespace-pre-wrap text-muted">
            {{ state.pending.text }}
          </p>
        </div>
        <div v-if="example && state?.loaded && !state.items.length && !state.pending" class="flex flex-1 items-center justify-center">
          <UButton color="neutral" variant="link" class="text-base font-normal text-muted" @click="suggest(example)">
            {{ example }}
          </UButton>
        </div>
      </div>
    </div>

    <div
      ref="composerBox" data-testid="composer"
      class="relative mx-auto w-full max-w-[880px] shrink-0 px-4 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] lg:px-5 lg:pb-6"
      :class="{ 'home-composer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary': compactHome }"
      :tabindex="compactHome ? -1 : undefined" @focusin="revealFromComposer" @click="compactHome && emit('reveal', !state)"
    >
      <p v-if="compactHome && homeNotice" role="status" class="mb-1.5 px-3 text-xs text-muted">{{ homeNotice }}</p>
      <UButton
        v-if="!collapsed && state && !state.follow" class="absolute -top-12 left-1/2 z-10 size-11 -translate-x-1/2 justify-center rounded-full"
        color="neutral" variant="outline" icon="i-lucide-arrow-down"
        aria-label="К последнему сообщению" @click="toBottom"
      />
      <p v-if="!compactHome && state?.details?.longChat" class="flex flex-wrap items-baseline gap-x-1.5 text-[13px] text-muted">
        <span>Чат стал длинным.</span>
        <UButton
          type="button" variant="link" class="min-h-11 px-0 text-[13px]" @click="emit('create')"
        >
          Начать новый
        </UButton>
      </p>
      <UAlert
        v-if="!compactHome && state?.sendError && state.pending" :description="state.sendError" color="error" variant="soft" class="mb-3"
        :actions="[
          { label: 'Повторить', disabled: state.sending, onClick: () => state && send(state) },
          { label: 'Изменить', variant: 'ghost', color: 'neutral', disabled: state.sending || !!draft.trim(), onClick: editPending },
        ]"
      />
      <UChatPrompt
        ref="composer" v-model="draft" :placeholder="placeholder" aria-label="Сообщение"
        :rows="1" :maxrows="compactHome ? 1 : 5" autoresize :maxlength="16000" submit-on-enter :disabled="!state"
        variant="naked" class="rounded-[22px] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary"
        :class="compactHome ? 'home-prompt bg-elevated p-0' : 'bg-elevated p-1.5'"
        :ui="{
          body: 'items-end',
          base: 'min-h-11 ps-3 pe-[52px] text-[16px] leading-6 py-2.5 lg:text-[15px]',
          trailing: 'inset-y-0 items-end pe-0',
        }"
        @submit="submit"
      >
        <template #trailing>
          <UButton
            type="submit" class="size-11 justify-center rounded-full"
            :color="draft.trim() ? 'primary' : 'neutral'" :variant="draft.trim() ? 'solid' : 'ghost'"
            aria-label="Отправить" title="Отправить" icon="i-lucide-arrow-up"
            :disabled="!state || !draft.trim() || !!state.pending || state.sending" :ui="{ leadingIcon: 'size-[22px]' }"
          />
        </template>
      </UChatPrompt>
    </div>
  </section>
</template>

<style scoped>
:deep(textarea:placeholder-shown), :deep(textarea::placeholder) {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.fade-top {
  mask-image: linear-gradient(transparent, black 20px);
}
@media (min-width: 760px) {
  .home-composer { padding-inline: 1.5rem; padding-bottom: max(1.125rem, env(safe-area-inset-bottom)); }
  .home-prompt {
    background: var(--ui-bg);
    box-shadow: inset 0 0 0 1px var(--ui-border);
  }
  .home-prompt:focus-within { outline: 2px solid var(--ui-primary); }
}
@media (760px <= width < 1024px) {
  .home-close { width: 2.75rem; flex-shrink: 0; justify-content: center; padding-inline: 0; }
  .home-close-icon { display: block; }
  .home-close-text { display: none; }
}
</style>
