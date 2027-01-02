<script setup lang="ts">
import { entryPhrase, type PhraseSpan } from '#shared/entry-phrase'
import type { EntryCommand } from '#shared/planner'
import { RequestError } from '~/composables/useNoteApi'

const props = defineProps<{ home?: boolean, timeZone: string }>()
const emit = defineEmits<{ changed: [] }>()
const input = useTemplateRef('input')
const mirror = useTemplateRef('mirror')
const hint = useId()
const api = useNoteApi()
const now = ref(Date.now())
const composing = ref(false)
const textareaRef = computed(() => input.value?.textareaRef)
defineExpose({ textareaRef })

type Attempt = { at: number, clientId: string, command: Extract<EntryCommand, { op: 'create' }> }
const draft = useAccountState(`phrase:${useSession().value!.generation}:${props.home ? 'home' : 'tasks'}`, () => ({
  text: '', busy: false, error: '', ignored: [] as PhraseSpan[], attempt: undefined as Attempt | undefined,
}))
const schedule = useTimeBoundary(tick)
function tick() {
  now.value = Date.now()
  schedule(draft.value.text && !draft.value.attempt ? performance.now() + 60_000 - (now.value % 60_000) : Infinity)
}
watch(() => [draft.value.text, draft.value.attempt], tick, { immediate: true })

// Оставленные текстом слова сдвигаются вместе с правками вокруг. После замены самого слова разбираем его снова.
function update(text: string) {
  const d = draft.value
  const before = d.text
  if (d.busy || text === before) return
  let left = 0
  let right = before.length
  const delta = text.length - before.length
  while (left < Math.min(before.length, text.length) && before[left] === text[left]) left++
  while (right > left && right + delta > left && before[right - 1] === text[right + delta - 1]) right--
  d.ignored = d.ignored.flatMap(({ from, to }) => {
    if (to <= left) return [{ from, to }]
    if (from >= right) return [{ from: from + delta, to: to + delta }]
    return []
  })
  d.text = text
  d.attempt = undefined
  d.error = ''
}

const parsed = computed(() => {
  const { text, ignored, attempt } = draft.value
  return entryPhrase(text, new Date(attempt?.at ?? now.value), props.timeZone, ignored)
})
const quick = computed(() => props.home && !parsed.value.startDate && !parsed.value.startAt)
const parts = computed(() => quick.value || composing.value ? [] : parsed.value.parts)
const chunks = computed(() => {
  const { text } = draft.value
  let start = 0
  return parts.value.map(({ from, to }) => {
    const chunk = { from, prefix: text.slice(start, from), value: text.slice(from, to) }
    start = to
    return chunk
  })
})

function syncScroll() {
  if (mirror.value) mirror.value.scrollTop = textareaRef.value?.scrollTop ?? 0
}
watch(chunks, syncScroll, { flush: 'post' })

function ignore({ from, to }: PhraseSpan) {
  draft.value.ignored.push({ from, to })
  draft.value.attempt = undefined
  draft.value.error = ''
  textareaRef.value?.focus({ preventScroll: true })
}

function create(): Attempt['command'] | undefined {
  if (quick.value) return { op: 'create', quick: true, body: draft.value.text }
  const { parts: _parts, ...values } = parsed.value
  if (!values.title) {
    draft.value.error = 'Введите название дела.'
    return
  }
  return { op: 'create', done: false, ...values }
}

async function submit() {
  const d = draft.value
  if (d.busy || composing.value || !d.text.trim()) return
  if (!d.attempt) {
    const command = create()
    if (!command) return
    d.attempt = { at: now.value, command, clientId: newClientId() }
  }
  const { command, clientId } = d.attempt
  d.busy = true
  d.error = ''
  try {
    await api('/planner/entries', { method: 'POST', body: { clientId, commands: [command] }, notifySelf: true })
    d.text = ''
    d.ignored = []
    d.attempt = undefined
    emit('changed')
  }
  catch (error) {
    d.error = error instanceof RequestError ? error.message : 'Не удалось сохранить. Проверьте подключение и повторите.'
  }
  finally { d.busy = false }
}

function enter(event: KeyboardEvent) {
  if (event.shiftKey || event.isComposing || event.keyCode === 229 || composing.value) return
  event.preventDefault()
  if (!event.repeat) void submit()
}
</script>

<template>
  <form data-testid="entry-phrase" :aria-busy="draft.busy" @submit.prevent="submit">
    <div class="relative min-w-0 rounded-[10px] bg-elevated focus-within:ring-2 focus-within:ring-primary">
      <div v-if="chunks.length" ref="mirror" class="phrase-text phrase-mirror" aria-hidden="true">
        <template v-for="chunk in chunks" :key="chunk.from">{{ chunk.prefix }}<mark>{{ chunk.value }}</mark></template>{{ draft.text.slice(parts.at(-1)?.to) }}
      </div>
      <UTextarea
        ref="input" :model-value="draft.text" :rows="1" :maxrows="5" autoresize variant="none" :readonly="draft.busy"
        :aria-label="home ? 'Быстрая заметка' : 'Новое дело'" :aria-describedby="hint"
        :placeholder="home ? 'Быстрая заметка…' : 'Позвонить завтра в 10'" enterkeyhint="send"
        :data-testid="home ? 'quick-note-input' : 'task-input'" class="w-full"
        :ui="{ base: 'phrase-text relative min-h-11 resize-none bg-transparent px-3 py-2.5' }"
        @update:model-value="update" @keydown.enter="enter" @scroll="syncScroll"
        @compositionstart="composing = true" @compositionend="composing = false"
      />
    </div>
    <p :id="hint" class="sr-only">Enter сохраняет запись. Shift+Enter добавляет строку.</p>
    <div v-if="draft.text.trim() && !composing" class="mt-1.5 flex flex-wrap items-center gap-1.5">
      <UButton
        v-for="part in parts" :key="part.from" type="button" trailing-icon="i-lucide-x" color="primary" variant="soft"
        class="min-h-11 max-w-full text-default" :ui="{ trailingIcon: 'size-3.5 text-muted' }" :disabled="draft.busy"
        :aria-label="`Оставить «${draft.text.slice(part.from, part.to)}» текстом`" @mousedown.prevent @click="ignore(part)"
      ><span class="truncate">{{ part.label }}</span></UButton>
      <UButton
        type="submit" class="ms-auto min-h-11" :loading="draft.busy"
        :data-testid="home ? 'quick-note-save' : 'task-save'" @mousedown.prevent
      >Добавить</UButton>
    </div>
    <p v-if="draft.error" role="alert" class="px-3 py-1 text-sm text-error">{{ draft.error }}</p>
  </form>
</template>

<style scoped>
.phrase-mirror,
:deep(.phrase-text) {
  font: inherit;
  font-size: 15px;
  line-height: 1.5rem;
  overflow-wrap: break-word;
  white-space: pre-wrap;
  scrollbar-width: none;
}

@media (width <= 820px) {
  .phrase-mirror,
  :deep(.phrase-text) { font-size: 16px; }
}

.phrase-mirror {
  position: absolute;
  inset: 0;
  overflow: hidden;
  padding: .625rem .75rem;
  pointer-events: none;
  color: transparent;
}

mark {
  color: transparent;
  background: color-mix(in srgb, var(--ui-primary) 20%, transparent);
  border-radius: 4px;
}
</style>
