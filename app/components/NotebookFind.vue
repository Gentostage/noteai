<script setup lang="ts">
import { EditorView } from '@codemirror/view'
import { searchFor, searchState, stepSearch, type NoteMatches } from '~/utils/editor-find'

const props = defineProps<{ view: EditorView, title: string, matches: NoteMatches }>()
const panel = useTemplateRef('panel')
const input = useTemplateRef('input')
const total = computed(() => props.matches.hits.length + props.matches.titleHits.length)
let returnTo: HTMLElement | undefined

function reveal() {
  const { view } = props
  const { hits, titleHits, current } = view.state.field(searchState)
  if (current < titleHits.length) view.dom.closest('[data-entry-scroll]')?.scrollTo(0, 0)
  else {
    const at = hits[current - titleHits.length]
    if (at !== undefined) view.dispatch({ effects: EditorView.scrollIntoView(at, { y: 'center' }) })
  }
}

function find(query: string, start?: number, inTitle?: boolean) {
  props.view.dispatch({ effects: searchFor.of({ query, title: props.title, start, inTitle }) })
  reveal()
}

function open(opener: HTMLElement) {
  const { view } = props
  const field = input.value!
  const heading = opener instanceof HTMLTextAreaElement && opener.closest('[data-entry-scroll]') ? opener : undefined
  if (panel.value!.hidden) returnTo = opener
  const selection = view.state.selection.main
  const start = heading?.selectionStart ?? selection.from
  const selected = heading ? heading.value.slice(start, heading.selectionEnd) : view.state.sliceDoc(start, selection.to)
  // На телефоне фокус должен попасть в поле внутри события нажатия.
  panel.value!.hidden = false
  field.focus({ preventScroll: true })
  if (selected && !panel.value!.contains(opener)) find(selected, start, !!heading)
  void nextTick(() => field.select())
}

function close(restore = true) {
  if (panel.value?.hidden) return
  panel.value!.hidden = true
  find('')
  if (restore) {
    if (returnTo === props.view.contentDOM) props.view.focus()
    else returnTo?.focus({ preventScroll: true })
  }
  returnTo = undefined
}

function step(delta: number) {
  props.view.dispatch({ effects: stepSearch.of(delta) })
  reveal()
}
function keydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Enter' && event.target === input.value) step(event.shiftKey ? -1 : 1)
  else if (event.key === 'Escape') close()
  else return
  event.preventDefault()
  event.stopPropagation()
}

watch(() => props.title, () => {
  if (props.matches.query) props.view.dispatch({ effects: searchFor.of({ query: props.matches.query, title: props.title }) })
})
defineExpose({ open, close })
</script>

<template>
  <Teleport to="#entry-find">
    <div ref="panel" hidden role="search" aria-label="Поиск внутри заметки" class="notebook-find" @keydown="keydown">
      <UIcon name="i-lucide-search" class="mx-1.5 size-4 shrink-0" />
      <!-- Обычный input вырезает переводы строк из выделенного фрагмента. -->
      <textarea
        ref="input" :rows="matches.query.split('\n', 3).length" wrap="off" inputmode="search" enterkeyhint="search" :spellcheck="false"
        autocomplete="off" autocapitalize="off" aria-label="Найти в заметке" placeholder="Найти в заметке"
        :value="matches.query" @input="find(($event.target as HTMLTextAreaElement).value)"
      />
      <span role="status" class="shrink-0 px-1 text-[13px] tabular-nums">
        <template v-if="matches.query">{{ total ? matches.current + 1 : 0 }} из {{ total }}</template>
      </span>
      <UButton
        icon="i-lucide-chevron-up" aria-label="Предыдущее совпадение" title="Предыдущее совпадение" :disabled="!total"
        variant="ghost" color="neutral" @pointerdown.prevent @click="step(-1)"
      />
      <UButton
        icon="i-lucide-chevron-down" aria-label="Следующее совпадение" title="Следующее совпадение" :disabled="!total"
        variant="ghost" color="neutral" @pointerdown.prevent @click="step(1)"
      />
      <UButton
        icon="i-lucide-x" aria-label="Закрыть поиск" title="Закрыть поиск" variant="ghost" color="neutral"
        @pointerdown.prevent @click="close()"
      />
    </div>
  </Teleport>
  <Teleport to="#entry-title-matches">
    <template v-if="matches.titleHits.length">
      <template v-for="(at, index) in matches.titleHits" :key="at">
        {{ title.slice(index ? matches.titleHits[index - 1]! + matches.query.length : 0, at) }}<mark
          class="note-match" :class="{ 'note-match-current': index === matches.current }"
        >{{ title.slice(at, at + matches.query.length) }}</mark>
      </template>{{ title.slice(matches.titleHits.at(-1)! + matches.query.length) }}
    </template>
  </Teleport>
</template>

<style>
.notebook-find:not([hidden]) {
  display: flex;
  align-items: center;
  gap: 2px;
  border-radius: 10px;
  padding: 2px 6px;
  margin: 0 18px 8px;
  background: var(--ui-bg-elevated);
  color: var(--ui-text-muted);
}
.notebook-find:focus-within { box-shadow: inset 0 0 0 1px var(--ui-border-accented); }
.notebook-find textarea {
  flex: 1;
  width: 0;
  min-width: 0;
  min-height: 32px;
  padding-block: 4px;
  line-height: 24px;
  resize: none;
  scrollbar-width: none;
  color: var(--ui-text-highlighted);
  font-size: 14px;
  outline: none;
}
.notebook-find button { justify-content: center; min-width: 30px; min-height: 32px; padding: 0; }
.note-match { border-radius: 3px; background: #ffe9a8; color: #24211a; }
.note-match * { color: inherit; background: transparent; }
.note-match-current { background: #ffc94d; outline: 1px solid #ad7200; }
.dark .note-match { background: #725421; color: #fff6db; }
.dark .note-match-current { background: #ffce63; color: #201803; }
@media (pointer: coarse), (width <= 820px) {
  .notebook-find textarea { font-size: 16px; }
  .notebook-find button { min-width: 44px; min-height: 44px; }
}
</style>
