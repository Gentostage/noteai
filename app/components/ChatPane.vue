<script setup lang="ts">
import type { ChatTransition, MessageItem } from '#shared/chat'
import type { FileInfo } from '#shared/files'
import type { SectionMeta } from '#shared/model'
import { hasChatDraft, type ChatView, type RuleDecision } from '~/composables/useNoteChat'

const props = defineProps<{
  state?: ChatView
  connected: boolean
  collapsed: boolean
  canCollapse: boolean
  mobile: boolean
  animateSlide: boolean
  blockedReason?: string
  home?: boolean
  memory?: boolean
  planner?: boolean
  notebook?: boolean
  sectionName?: string
  sections: SectionMeta[]
  example?: string
  areaError: string
  refreshArea: () => void
  refresh: (state: ChatView) => Promise<void>
  loadMore: (state: ChatView) => Promise<void>
  send: (state: ChatView, text?: string, retryOf?: MessageItem) => Promise<void>
  editDraft: (state: ChatView, text: string) => void
  editPending: (state: ChatView) => void
  confirmProposal: (state: ChatView, proposalId: string) => Promise<void>
  decideRule: (state: ChatView, messageId: string, decision: RuleDecision) => Promise<void>
  ruleDecisions: ReadonlySet<string>
  decidePhoto: (state: ChatView, id: string, decision: RuleDecision) => Promise<void>
  photoDecisions: ReadonlySet<string>
}>()
const emit = defineEmits<{
  reveal: [focus?: boolean], collapse: [], history: [opener: HTMLElement], create: [],
  openTransition: [target: ChatTransition & { name: string, chatId?: string }],
  slideFinished: [],
}>()
const draft = defineModel<string>('draft', { required: true })
const pane = useTemplateRef('pane')
const composer = useTemplateRef('composer')
const composerBox = useTemplateRef('composerBox')
const list = useTemplateRef('list')
const heading = useTemplateRef('heading')
const picker = useTemplateRef('picker')
const photos = useChatPhotos()
const voice = useChatVoice(props.editDraft, props.refresh)
const { owner: recorder, seconds, levels } = voice
const viewer = ref<{ images: FileInfo[], index: number }>()
const attachmentUrl = useAttachmentUrl()
const lastChanged = computed(() => props.state?.items.findLast(item => item.changes.length && item.status !== 'processing'))
const lastMessage = computed(() => props.state?.items.at(-1))
const lastReply = computed(() => props.state?.items.findLast(item => item.role === 'assistant'))
const sectionNames = computed(() => new Map(props.sections.map(section => [section.id, section.name])))
const replyNotice = ref('')
const anchors = new Map<string, { id: string, offset: number }>()
const title = computed(() => props.state?.details?.title ?? (props.planner ? 'Чат ежедневника'
  : props.notebook ? 'Чат заметок'
  : props.home ? 'Чат Главной' : props.sectionName ? 'Чат · ' + props.sectionName : 'Чат'))
const placeholder = computed(() => props.memory ? 'Что запомнить?' : props.planner ? 'Запишите в ежедневник…'
  : props.notebook ? 'Что сделать с заметкой?'
  : props.sectionName ? `Запишите в «${props.sectionName}»…` : 'Спросите или настройте…')
const compact = computed(() => props.collapsed)
const draftPhotos = computed(() => props.state?.photos ?? [])
const readyPhotos = computed(() => draftPhotos.value.flatMap(photo => photo.file ? [photo.file] : []))
const voiceStatus = computed(() => props.state?.voice.status ?? 'idle')
const hasContent = computed(() => !!(draft.value.trim() || draftPhotos.value.length))
const tooLong = computed(() => draft.value.trim().length > 16000)
const canSubmit = computed(() => {
  const state = props.state
  return state && !props.blockedReason && !state.archived && !state.pending && !state.sending && hasContent.value && !tooLong.value
    && voiceStatus.value === 'idle' && !state.voice.audio && readyPhotos.value.length === draftPhotos.value.length
})
const homeNotice = computed(() => {
  if (props.state?.sendError) return 'Не удалось отправить'
  if (props.state?.pending || props.state?.sending || lastMessage.value?.status === 'processing') return 'Ассистент отвечает…'
  return replyNotice.value
})
watch([() => props.state?.key, compact], () => { replyNotice.value = '' })
watch([() => props.state, compact], ([state, collapsed], [previous]) => {
  if (previous && (state !== previous || collapsed)) {
    voice.stop(previous, 'Запись остановлена при выходе из чата.')
    viewer.value = undefined
  }
})
watch(() => props.blockedReason, (reason) => {
  if (reason && recorder.value) voice.stop(recorder.value, 'Запись остановлена.')
})
watch([() => props.state, voiceStatus], ([state, status], [previous, last]) => {
  if (state === previous && state && status === 'idle' && last === 'transcribing' && !state.voice.error && !compact.value) {
    const textarea = composer.value?.textareaRef
    textarea?.focus({ preventScroll: true })
    textarea?.setSelectionRange(state.draft.length, state.draft.length)
  }
}, { flush: 'post' })
watch([() => props.state?.key, () => props.state?.loaded, () => lastReply.value?.id, () => lastReply.value?.status],
  ([key, loaded, id, status], [previousKey, previousLoaded, previousId, previousStatus]) => {
    if (compact.value && loaded && previousLoaded && key === previousKey && id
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

watch([() => props.state?.key, () => props.collapsed], restoreScroll, { flush: 'post' })
watch([
  () => lastMessage.value?.id, () => lastMessage.value?.text,
  () => lastMessage.value?.changes.length, () => lastMessage.value?.steps.length,
  () => lastMessage.value?.outcome?.label, () => lastMessage.value?.transitions, () => lastMessage.value?.proposal,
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

async function suggest(text: string) {
  if (!draft.value.trim()) draft.value = text
  await nextTick()
  composer.value?.textareaRef?.focus()
}

function focusHeading() { heading.value?.focus() }
function focusComposer() {
  const textarea = composer.value?.textareaRef
  if (!textarea || textarea.disabled) return false
  pane.value?.removeAttribute('inert')
  textarea.focus({ preventScroll: true })
  return document.activeElement === textarea
}
function focusOpen() {
  composerBox.value?.focus({ preventScroll: true })
}
function revealFromComposer(event: FocusEvent) {
  if (compact.value && event.target instanceof HTMLTextAreaElement) emit('reveal')
}
defineExpose({ suggest, focusHeading, focusComposer, focusOpen })

function submit() {
  const state = props.state
  if (!state || !canSubmit.value) return
  toBottom()
  emit('reveal')
  void props.send(state, draft.value.trim())
}

function submitPhotosOnly(event: KeyboardEvent) {
  // UChatPrompt пропускает submit без текста. Обрабатываем Enter после его проверки IME.
  if (event.defaultPrevented && event.target instanceof HTMLTextAreaElement && !draft.value.trim() && readyPhotos.value.length) submit()
}

function retry(message: MessageItem) {
  const state = props.state
  const original = state?.items.find(item => item.id === message.replyTo)
  if (!state || !original || props.blockedReason) return
  toBottom()
  void props.send(state, original.text, original)
}

function editPendingMessage() {
  const state = props.state
  if (!state?.pending || hasChatDraft(state) || state.sending) return
  props.editPending(state)
  void nextTick(() => composer.value?.textareaRef?.focus())
}

function refreshFeed() { if (props.state) void props.refresh(props.state) }
async function confirmProposalForChat(proposalId: string) {
  if (props.state) await props.confirmProposal(props.state, proposalId)
}

function decideRuleForChat(messageId: string, decision: RuleDecision) {
  if (props.state) void props.decideRule(props.state, messageId, decision)
}

function decidePhotoForChat(id: string, decision: RuleDecision) {
  if (props.state) void props.decidePhoto(props.state, id, decision)
}

function addPhotos(files: FileList | null | undefined) {
  const state = props.state
  if (!state || state.archived || props.blockedReason || !files?.length) return
  photos.add(state, Array.from(files))
  emit('reveal')
}

function picked(event: Event) {
  const input = event.target as HTMLInputElement
  addPhotos(input.files)
  input.value = ''
}

function pastePhotos(event: ClipboardEvent) {
  if (!event.clipboardData?.files.length || !props.state || props.blockedReason) return
  event.preventDefault()
  addPhotos(event.clipboardData.files)
}

function dragPhotos(event: DragEvent) {
  if (!event.dataTransfer?.types.includes('Files') || !props.state || props.blockedReason) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'copy'
}

function dropPhotos(event: DragEvent) {
  if (!event.dataTransfer?.files.length || !props.state || props.blockedReason) return
  event.preventDefault()
  addPhotos(event.dataTransfer.files)
}

function viewPhoto(file: FileInfo) {
  const images = readyPhotos.value
  const index = images.findIndex(photo => photo.id === file.id)
  if (index >= 0) viewer.value = { images, index }
}

function startVoice() {
  const state = props.state
  if (!state || props.blockedReason) return
  emit('reveal')
  void voice.start(state)
}
</script>

<template>
  <section
    ref="pane" class="chat-pane relative min-h-0 min-w-0 flex-col bg-default" aria-label="Чат с NoteAI" data-testid="chat-pane"
    @paste="pastePhotos" @dragover="dragPhotos" @drop="dropPhotos"
  >
    <Transition name="chat-slide" :css="animateSlide" @after-leave="emit('slideFinished')">
      <div v-show="!collapsed" :inert="collapsed" class="flex min-h-0 flex-1 flex-col bg-default">
        <header class="chat-header flex w-full shrink-0 items-start gap-0">
          <div class="min-w-0 flex-1 pt-1">
            <h2
              ref="heading" tabindex="-1" class="truncate text-[15px] leading-[1.4] font-semibold text-highlighted outline-none"
              data-testid="chat-title" :title="title"
            >
              {{ title }}
            </h2>
            <p v-if="context" data-testid="chat-context" class="mt-0.5 text-[12.5px] leading-5 text-muted">
              {{ context }}
            </p>
            <span data-testid="connection-status" role="status" class="text-[13px] text-muted" :class="{ 'sr-only': connected }">
              {{ connected ? 'На связи' : 'Нет связи' }}
            </span>
          </div>
          <UButton
            type="button" color="neutral" variant="ghost" icon="i-lucide-history"
            aria-label="Прошлые чаты" title="Прошлые чаты" @click="emit('history', $event.currentTarget as HTMLElement)"
          />
          <UButton
            type="button" color="neutral" variant="ghost" icon="i-lucide-plus"
            aria-label="Новый чат" title="Новый чат" @click="emit('create')"
          />
          <UButton
            type="button" color="neutral" variant="ghost" :icon="mobile ? 'i-lucide-chevron-down' : 'i-lucide-message-square'"
            :aria-label="canCollapse ? 'К данным раздела' : 'Закрыть'" title="Свернуть чат" @click="emit('collapse')"
          />
        </header>

        <div
          :key="state?.key" ref="list" data-testid="chat-messages"
          class="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]"
          :class="{ 'fade-top': state && state.scrollTop > 1 }" @scroll.passive="readScroll"
        >
          <div class="mx-auto flex min-h-full w-full flex-col px-[18px]">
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
            <div v-if="state && (state.items.length || state.pending || state.before !== null)" class="mt-auto space-y-3.5 py-2">
              <div v-if="state.before !== null" class="text-center">
                <UButton color="neutral" variant="link" class="text-muted" :loading="state.loadingMore" @click="earlier">
                  Показать предыдущие
                </UButton>
              </div>
              <ChatBubble
                v-for="item in state.items" :key="item.id" :message="item" :retry-disabled="!!blockedReason || !!state.pending || state.sending"
                :last-changed="lastChanged?.id === item.id" :confirm-proposal="confirmProposalForChat"
                :rule-section-name="sectionNames.get(item.ruleSuggestion?.sectionId ?? '')" :deciding-rule="ruleDecisions.has(item.id)"
                :deciding-photo="photoDecisions.has(item.photoPlan?.id ?? '')" @decide-photo="decidePhotoForChat"
                @decide-rule="decideRuleForChat(item.id, $event)"
                @undone="refreshFeed" @retry="retry(item)" @open-transition="emit('openTransition', $event)"
              />
              <div v-if="state.pending" class="ms-auto grid max-w-[89%] justify-items-end gap-1.5">
                <ChatPhotos v-if="state.pending.photos?.length" :photos="state.pending.photos" />
                <p v-if="state.pending.text" class="rounded-[18px] bg-elevated px-4 py-3 wrap-anywhere whitespace-pre-wrap text-muted">
                  <InlineText :text="state.pending.text" />
                </p>
              </div>
            </div>
            <div v-if="example && !blockedReason && state?.loaded && !state.items.length && !state.pending" class="flex flex-1 items-center justify-center">
              <UButton color="neutral" variant="link" class="text-base font-normal text-muted" @click="suggest(example)">
                {{ example }}
              </UButton>
            </div>
          </div>
        </div>
      </div>
    </Transition>

    <div
      ref="composerBox" data-testid="composer"
      class="chat-composer relative mx-auto w-full max-w-[752px] shrink-0 px-3.5 pt-2 pb-[max(14px,var(--workspace-bottom-inset))]"
      :class="{ 'px-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary': compact }"
      :tabindex="compact ? -1 : undefined" @focusin="revealFromComposer" @click="compact && emit('reveal', !state)"
    >
      <p v-if="compact && homeNotice" role="status" class="mb-1.5 px-3 text-xs text-muted">{{ homeNotice }}</p>
      <UButton
        v-if="!collapsed && state && !state.follow" class="absolute -top-12 left-1/2 z-10 size-11 -translate-x-1/2 justify-center rounded-full"
        color="neutral" variant="outline" icon="i-lucide-arrow-down"
        aria-label="К последнему сообщению" @click="toBottom"
      />
      <p v-if="!compact && state?.details?.longChat" class="flex flex-wrap items-baseline gap-x-1.5 text-[13px] text-muted">
        <span>Чат стал длинным.</span>
        <UButton
          type="button" variant="link" class="min-h-11 px-0 text-[13px]" @click="emit('create')"
        >
          Начать новый
        </UButton>
      </p>
      <UAlert
        v-if="!compact && state?.sendError && state.pending" :description="state.sendError" color="error" variant="soft" class="mb-3"
        :actions="[
          { label: 'Повторить', disabled: state.sending || !!blockedReason, onClick: () => state && send(state) },
          { label: 'Изменить', variant: 'ghost', color: 'neutral', disabled: state.sending || hasChatDraft(state), onClick: editPendingMessage },
        ]"
      />
      <template v-if="state && !compact && !blockedReason">
        <UAlert
          v-if="state.voice.error" :description="state.voice.error" color="error" variant="soft" class="mb-2"
          :actions="state.voice.audio ? [
            { label: 'Повторить распознавание', onClick: () => state && voice.transcribe(state) },
            { label: 'Удалить запись', variant: 'ghost', color: 'neutral', onClick: () => state && voice.dismiss(state) },
          ] : [{ label: 'Повторить запись', disabled: !!recorder, onClick: startVoice }]"
        />
        <p v-if="state.photoError" role="alert" class="mb-1 px-2 text-sm text-error">{{ state.photoError }}</p>
        <p v-if="tooLong" role="alert" class="mb-1 px-2 text-sm text-error">Сократите сообщение до 16 000 символов.</p>
        <div v-for="photo in draftPhotos.filter(photo => photo.error)" :key="photo.id" class="mb-1 flex items-center gap-2 px-2">
          <p role="alert" class="min-w-0 text-sm wrap-anywhere text-error">{{ photo.name }}. {{ photo.error }}</p>
          <UButton type="button" variant="link" class="min-h-11 shrink-0" @click="photos.retry(state, photo)">Повторить</UButton>
        </div>
      </template>
      <div v-if="blockedReason" class="flex items-center justify-between gap-2 rounded-[22px] bg-elevated px-3 py-1 text-sm text-muted">
        <p role="status" class="py-2">{{ blockedReason }}</p>
        <UButton
          v-if="compact" type="button" variant="ghost" color="neutral" icon="i-lucide-message-square"
          class="size-11 shrink-0 justify-center" aria-label="Открыть чат" @click.stop="emit('reveal', true)"
        />
      </div>
      <div
        v-else
        class="rounded-[22px] bg-elevated p-1 has-[textarea:focus-visible]:ring-2 has-[textarea:focus-visible]:ring-primary"
        @keydown.enter="submitPhotosOnly"
      >
        <input ref="picker" type="file" :accept="photos.accept" multiple hidden @change="picked">
        <div v-if="state && draftPhotos.length && !compact" class="flex gap-2 overflow-auto px-1.5 pt-1.5 pb-0.5">
          <div v-for="photo in draftPhotos" :key="photo.id" class="relative shrink-0 overflow-hidden rounded-xl bg-default">
            <button
              v-if="photo.file" type="button" class="block cursor-zoom-in outline-primary"
              :aria-label="`Открыть фото «${photo.name}»`" @click="viewPhoto(photo.file)"
            >
              <img :src="attachmentUrl(photo.file.id)" :alt="photo.name" class="h-[72px] w-auto min-w-[72px] max-w-[120px] object-cover">
            </button>
            <div v-else class="grid size-[72px] place-items-center" role="status" :aria-label="photo.error ? 'Ошибка загрузки' : 'Загружаю фото'">
              <UIcon :name="photo.error ? 'i-lucide-image-off' : 'i-lucide-loader-circle'" class="size-5 text-muted" :class="{ 'animate-spin': !photo.error }" />
            </div>
            <UButton
              type="button" size="xs" icon="i-lucide-x" class="absolute end-1 top-1 size-6 min-h-0! min-w-0! justify-center rounded-full bg-black/65 p-0 text-white after:absolute after:-inset-2.5 hover:bg-black/90"
              :aria-label="`Убрать фото «${photo.name}»`" title="Убрать фото" @click="photos.remove(state, photo.id)"
            />
          </div>
        </div>
        <ChatVoiceControls
          v-if="state && voiceStatus !== 'idle'" :status="voiceStatus" :seconds="seconds" :levels="levels"
          @stop="voice.stop(state)" @cancel="voice.cancel(state)"
        />
        <UChatPrompt
          v-show="voiceStatus === 'idle'" ref="composer" v-model="draft"
          :placeholder="draftPhotos.length && !compact ? 'Можно добавить подпись' : placeholder" aria-label="Сообщение"
          :rows="1" :maxrows="compact ? 1 : 5" autoresize :maxlength="16000" submit-on-enter :autofocus="false" :disabled="!state"
          variant="naked" class="p-0"
          :ui="{
            body: 'items-end',
            base: ['min-h-11 pe-[48px] text-[16px] leading-6 py-2.5 lg:text-[15px]', compact ? 'ps-3' : 'ps-[46px]'],
            leading: 'inset-y-0 items-end ps-0',
            trailing: 'inset-y-0 items-end pe-0',
          }"
          @submit="submit"
        >
          <template v-if="!compact" #leading>
            <UButton
              type="button" variant="ghost" color="neutral" class="size-11 justify-center rounded-full text-muted"
              icon="i-lucide-image" aria-label="Добавить фото" title="Добавить фото" :disabled="!state || state.archived"
              @click="picker?.click()"
            />
          </template>
          <template #trailing>
            <UButton
              v-if="compact && !state" type="button" variant="ghost" color="neutral" class="size-11 justify-center rounded-full text-muted"
              icon="i-lucide-arrow-up" aria-label="Открыть чат" title="Открыть чат" @click.stop="emit('reveal', true)"
            />
            <UButton
              v-else-if="compact || !hasContent" type="button" variant="ghost" color="neutral" class="size-11 justify-center rounded-full text-muted"
              icon="i-lucide-mic" aria-label="Продиктовать" title="Продиктовать"
              :disabled="!state || state.archived || !!recorder || !!state.voice.audio" @click.stop="startVoice"
            />
            <UButton
              v-else type="button" class="size-11 justify-center rounded-full" aria-label="Отправить" title="Отправить"
              icon="i-lucide-arrow-up" :disabled="!canSubmit" :ui="{ leadingIcon: 'size-[22px]' }" @click="submit"
            />
          </template>
        </UChatPrompt>
      </div>
      <AttachmentViewer v-if="viewer" v-model:index="viewer.index" :images="viewer.images" @close="viewer = undefined" />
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
.chat-header { padding: 10px 8px 6px 18px; }
.chat-header button { justify-content: center; padding: 0; color: var(--ui-text-muted); }
.chat-header button :deep(span) { width: 17px; height: 17px; }
@media (max-width: 820px) {
  .chat-pane { background: transparent; }
  .chat-composer { z-index: 1; max-width: none; background: var(--ui-bg); }
  .chat-pane:not(.chat-icon) .chat-composer { pointer-events: auto; }
}
@media (max-width: 820px) and (prefers-reduced-motion: no-preference) {
  .chat-slide-enter-active, .chat-slide-leave-active,
  .chat-icon:has(.chat-slide-enter-active, .chat-slide-leave-active) {
    transition: transform 240ms cubic-bezier(.2, .8, .2, 1), opacity 160ms ease;
  }
  .chat-pane:not(.chat-icon) > :is(.chat-slide-enter-from, .chat-slide-leave-to),
  .chat-icon:has(.chat-slide-enter-from, .chat-slide-leave-to) {
    opacity: 0;
    transform: translateY(100%);
  }
}
@media (min-width: 821px) and (pointer: fine) {
  .chat-header button { width: 32px; height: 32px; min-width: 32px; min-height: 32px; }
}
</style>
