<script setup lang="ts">
import { EditorView } from '@codemirror/view'
import { currentBodyHit, replaceSearch, searchFor, searchState, stepSearch, type NoteMatches } from '~/utils/editor-find'
import { unfoldAt } from '~/utils/editor-fold'
import { tableSelection } from '~/utils/editor-table-view'

const props = defineProps<{ view: EditorView, title: string, matches: NoteMatches, readOnly?: boolean }>()
const panel = useTemplateRef('panel')
const input = useTemplateRef('input')
const replaceRow = useTemplateRef('replaceRow')
const total = computed(() => props.matches.hits.length + props.matches.titleHits.length)
const replacement = ref('')
const toast = useToast()
let lastReplace: ReturnType<typeof replaceSearch>
let undoToast: ReturnType<typeof toast.add>['id'] | undefined
let panelUndo = false
let returnTo: HTMLElement | undefined

function reveal() {
  const { view } = props
  const matches = view.state.field(searchState)
  const { titleHits, current } = matches
  if (current < titleHits.length) view.dom.closest('[data-entry-scroll]')?.scrollTo(0, 0)
  else {
    const at = currentBodyHit(matches)
    if (at !== undefined) {
      unfoldAt(view, at)
      const tableMatch = () => view.dom.querySelector('.md-table .note-match-current')
      const target = tableMatch()
      if (target) target.scrollIntoView({ block: 'center', inline: 'nearest' })
      else {
        view.dispatch({ effects: EditorView.scrollIntoView(at, { y: 'center' }) })
        // CodeMirror сначала подводит к блоку таблицы, если её ещё нет в видимой области.
        requestAnimationFrame(() => {
          if (panel.value && !panel.value.hidden && view.state.field(searchState) === matches) {
            tableMatch()?.scrollIntoView({ block: 'center', inline: 'nearest' })
          }
        })
      }
    }
  }
}

function find(query: string, start?: number, inTitle?: boolean) {
  props.view.dispatch({ effects: searchFor.of({ query, title: props.title, start, inTitle }) })
  reveal()
}

function updateQuery(event: Event) {
  panelUndo = false
  find((event.target as HTMLTextAreaElement).value)
}

function open(opener: HTMLElement) {
  const { view } = props
  const field = input.value!
  const heading = opener instanceof HTMLTextAreaElement && opener.matches('[aria-label="Заголовок"]') ? opener : undefined
  if (panel.value!.hidden) returnTo = opener
  const selection = tableSelection(view, opener) ?? view.state.selection.main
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
  panelUndo = false
  find('')
  if (restore) {
    if (!returnTo?.isConnected || returnTo === props.view.contentDOM) props.view.focus()
    else returnTo.focus({ preventScroll: true })
  }
  returnTo = undefined
}

function step(delta: number) {
  props.view.dispatch({ effects: stepSearch.of(delta) })
  reveal()
}

function clearUndo() {
  if (undoToast !== undefined) toast.remove(undoToast)
  undoToast = undefined
  lastReplace = undefined
  panelUndo = false
}

function undoReplacement(action: typeof lastReplace) {
  if (!action || props.readOnly || action !== lastReplace) return false
  const undone = action.undo()
  clearUndo()
  if (undone && !panel.value?.hidden) reveal()
  return undone
}

function replace(all: boolean) {
  if (props.readOnly) return
  const action = replaceSearch(props.view, replacement.value, all)
  if (!action) {
    if (!all) reveal()
    return
  }
  clearUndo()
  lastReplace = action
  panelUndo = true
  reveal()
  if (all) {
    undoToast = toast.add({
      title: `Заменено: ${action.count}`, duration: 8000,
      actions: [{ label: 'Отменить', onClick: () => { undoReplacement(action) } }],
    }).id
  }
}

function keydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Enter' && event.target === input.value) step(event.shiftKey ? -1 : 1)
  else if (event.key === 'Enter' && event.target instanceof HTMLTextAreaElement && !event.shiftKey && !props.readOnly) replace(false)
  else if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.code === 'KeyZ' && panelUndo) {
    if (!undoReplacement(lastReplace)) return
  }
  else if (event.key === 'Escape') close()
  else return
  event.preventDefault()
  event.stopPropagation()
}

watch(() => props.title, () => {
  if (props.matches.query) props.view.dispatch({ effects: searchFor.of({ query: props.matches.query, title: props.title }) })
})
watch(() => props.matches, () => {
  if (lastReplace && !lastReplace.canUndo()) clearUndo()
})
watch(() => props.readOnly, (reading) => {
  const hit = props.view.dom.querySelector('.note-match-current')
  const scroller = props.view.dom.closest('[data-entry-scroll]')
  if (hit && scroller) {
    const bounds = scroller.getBoundingClientRect()
    const rect = hit.getBoundingClientRect()
    if (rect.bottom > bounds.top && rect.top < bounds.bottom) {
      // Строка замены уменьшает видимую область. Оставляем найденное в ней.
      void nextTick(() => props.view.dispatch({ effects: EditorView.scrollIntoView(currentBodyHit(props.matches) ?? 0, { y: 'nearest' }) }))
    }
  }
  if (!reading) return
  if (replaceRow.value?.contains(document.activeElement)) input.value?.focus({ preventScroll: true })
  clearUndo()
})
onScopeDispose(clearUndo)
defineExpose({ open, close })
</script>

<template>
  <Teleport to="#entry-find">
    <div ref="panel" hidden role="search" aria-label="Поиск внутри заметки" class="notebook-find" @keydown="keydown">
      <div class="notebook-find-row">
        <!-- Обычный input вырезает переводы строк из выделенного фрагмента. -->
        <textarea
          ref="input" :rows="matches.query.split('\n', 3).length" wrap="off" inputmode="search" enterkeyhint="search" :spellcheck="false"
          autocomplete="off" autocapitalize="off" aria-label="Найти в заметке" placeholder="Найти"
          :value="matches.query" @input="updateQuery"
        />
        <span role="status" class="min-w-13 shrink-0 px-1 text-center text-[13px] tabular-nums">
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
      <div v-if="!readOnly" ref="replaceRow" class="notebook-find-row">
        <textarea
          v-model="replacement" :rows="replacement.split('\n', 3).length" wrap="off" enterkeyhint="go" :spellcheck="false"
          autocomplete="off" autocapitalize="off" aria-label="Заменить на" placeholder="Заменить на"
          @input="panelUndo = false"
        />
        <UButton
          label="Заменить" variant="ghost" :disabled="currentBodyHit(matches) === undefined"
          class="notebook-replace-action" @pointerdown.prevent @click="replace(false)"
        />
        <UButton
          label="Все" variant="ghost" :disabled="!matches.hits.length"
          class="notebook-replace-action" @pointerdown.prevent @click="replace(true)"
        />
      </div>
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
  display: grid;
  gap: 5px;
  border: 1px solid var(--ui-border);
  border-radius: 12px;
  padding: 6px;
  margin: 0 26px 6px;
  color: var(--ui-text-muted);
}
.notebook-find-row { display: flex; align-items: center; gap: 4px; }
.notebook-find textarea {
  flex: 1;
  width: 0;
  min-width: 0;
  min-height: 36px;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--ui-bg-elevated);
  line-height: 24px;
  resize: none;
  scrollbar-width: none;
  color: var(--ui-text-highlighted);
  font-size: 14px;
  outline: none;
}
.notebook-find textarea:focus-visible { outline: 2px solid var(--ui-primary); outline-offset: -2px; }
.notebook-find button { justify-content: center; min-width: 34px; min-height: 36px; padding: 0; }
.notebook-find .notebook-replace-action { padding-inline: 8px; white-space: nowrap; }
.note-match { border-radius: 3px; background: #ffe9a8; color: #24211a; }
.note-match * { color: inherit; background: transparent; }
.note-match-current { background: #ffc94d; outline: 1px solid #ad7200; }
.dark .note-match { background: #725421; color: #fff6db; }
.dark .note-match-current { background: #ffce63; color: #201803; }
@media (pointer: coarse), (width <= 820px) {
  .notebook-find:not([hidden]) { margin-inline: 10px; }
  .notebook-find textarea { min-height: 44px; padding-block: 10px; font-size: 16px; }
  .notebook-find button { min-width: 44px; min-height: 44px; }
}
</style>
