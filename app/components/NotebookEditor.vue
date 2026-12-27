<script setup lang="ts">
import { defaultKeymap, history, historyKeymap, redo } from '@codemirror/commands'
import { EditorState, Transaction } from '@codemirror/state'
import { EditorView, keymap, placeholder } from '@codemirror/view'
import type { EntryBinding, EntryLink, EntrySuggestions } from '#shared/planner'
import { bindingsIn, editorLinks, refreshLinks, type FollowLink } from '~/utils/editor-links'
import { markdownDisplay } from '~/utils/editor-markdown'

const props = defineProps<{ text: string, label: string, autofocus?: boolean, links: EntryLink[], chosen?: EntryBinding[] }>()
const emit = defineEmits<{ edit: [patch: { body: string, links: EntryBinding[] }], follow: [link: FollowLink] }>()
const api = useNoteApi()
const root = useTemplateRef('root')
const active = ref(false)
let view: EditorView | undefined

const buttons = [
  { title: 'Ссылка на запись', symbol: '[[ ]]', prefix: '[[', suffix: ']]' },
  { title: 'Дело', symbol: '☑', prefix: '- [ ] ' },
  { title: 'Список', symbol: '•', prefix: '- ' },
  { title: 'Заголовок', symbol: 'H', prefix: '## ' },
  { title: 'Жирный', symbol: 'B', prefix: '**', suffix: '**' },
  { title: 'Цитата', symbol: '❝', prefix: '> ' },
]

function apply(prefix: string, suffix?: string) {
  if (!view) return
  const { doc, selection } = view.state
  const { from, to } = selection.main
  if (suffix) {
    const insert = prefix + doc.sliceString(from, to) + suffix
    view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + prefix.length, head: to + prefix.length },
      scrollIntoView: true, userEvent: 'input' })
  }
  else {
    const first = doc.lineAt(from).number
    const last = doc.lineAt(to > from ? to - 1 : to).number
    const changes = []
    for (let n = first; n <= last; n++) {
      const row = doc.line(n)
      const remove = row.text.startsWith(prefix)
      changes.push({ from: row.from, to: row.from + (remove ? prefix.length : 0), insert: remove ? '' : prefix })
    }
    view.dispatch({ changes, scrollIntoView: true, userEvent: 'input' })
  }
  view.focus()
}

function continueList(view: EditorView) {
  const { doc, selection } = view.state
  const { from, empty } = selection.main
  const row = doc.lineAt(from)
  if (!empty || from !== row.to) return false
  const marker = /^(\s*)([-*+] (?:\[[xX ]\] )?|(\d{1,9})[.)] )/.exec(row.text)
  if (!marker) return false
  const next = marker[3] ? marker[0].replace(marker[3], String(Number(marker[3]) + 1)) : marker[0].replace(/\[[xX]\]/, '[ ]')
  if (row.text === marker[0]) view.dispatch({ changes: { from: row.from, to: row.to }, userEvent: 'delete' })
  else view.dispatch({ ...view.state.replaceSelection('\n' + next), userEvent: 'input', scrollIntoView: true })
  return true
}

function startEditing() { view?.focus() }
function finish() { view?.contentDOM.blur() }
defineExpose({ startEditing, finish })

function state(text: string) {
  const separator = /\r\n?|\n/.exec(text)?.[0] ?? '\n'
  const known = new Map(props.links.map(item => [item.targetId, item]))
  const initial = props.chosen?.length
    ? props.chosen.map(({ at, targetId }) => ({ title: null, area: null, ...known.get(targetId), at, targetId }))
    : props.links
  return EditorState.create({
    doc: text,
    extensions: [
      history(), editorLinks({
        open: link => emit('follow', link),
        find: (query, signal) => api<EntrySuggestions>('/planner/links?' + new URLSearchParams({ query }), { signal }),
      }, initial),
      markdownDisplay, EditorView.lineWrapping, placeholder('Добавить текст'),
      EditorView.contentAttributes.of({ 'aria-label': props.label, lang: 'ru', spellcheck: 'true' }),
      keymap.of([
        { key: 'Mod-Shift-z', run: redo, preventDefault: true },
        { key: 'Mod-b', run: () => { apply('**', '**'); return true } },
        { key: 'Escape', run: () => { finish(); return true } },
        { key: 'Enter', run: continueList }, ...defaultKeymap, ...historyKeymap,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.focusChanged) active.value = update.view.hasFocus
        if (update.docChanged) emit('edit', {
          body: update.state.doc.sliceString(0, undefined, separator), links: bindingsIn(update.state),
        })
      }),
    ],
  })
}

onMounted(() => {
  view = new EditorView({ parent: root.value!, state: state(props.text) })
  if (props.autofocus) view.focus()
})
watch([() => props.text, () => props.links], ([text, links], [, oldLinks]) => {
  // Чужая правка не попадает в локальную историю Undo. Ввод, включая IME,
  // не возвращаем обратно в редактор при обновлении реактивного черновика.
  if (!view) return
  if (view.state.doc.toString() !== text.replace(/\r\n?/g, '\n')) view.setState(state(text))
  else if (links !== oldLinks) view.dispatch({ effects: refreshLinks.of(links), annotations: Transaction.addToHistory.of(false) })
})
onBeforeUnmount(() => view?.destroy())
</script>

<template>
  <div ref="root" class="md-body" data-testid="notebook-editor" />
  <Teleport defer to="#entry-toolbar">
    <div v-if="active" role="toolbar" aria-label="Оформление" class="flex justify-around border-t border-default bg-default min-[760px]:hidden">
      <UButton
        v-for="item of buttons" :key="item.title" variant="ghost" color="neutral" class="size-11 justify-center text-base"
        :class="item.symbol === 'B' && 'font-bold'" :aria-label="item.title"
        @pointerdown.prevent @click="apply(item.prefix, item.suffix)"
      >{{ item.symbol }}</UButton>
    </div>
  </Teleport>
</template>

<style>
.md-body .cm-editor {
  color: var(--ui-text-highlighted);
  font-size: 15px;
}
.md-body .cm-focused { outline: none; }
.md-body .cm-editor .cm-scroller { font: inherit; line-height: 1.6; overflow: visible; }
.md-body .cm-editor .cm-content {
  min-height: 4.5rem;
  padding: 0 0 .75rem;
  caret-color: var(--ui-primary);
  overflow-wrap: anywhere;
}
.md-body .cm-editor .cm-line { padding: 0; }
.md-body .cm-editor .cm-placeholder { color: var(--ui-text-muted); }
.md-body .cm-line.md-heading { font-size: 1.05rem; font-weight: 650; line-height: 1.45; }
.md-body .cm-line.md-h1 { font-size: 1.25rem; }
.md-body .cm-line.md-h2 { font-size: 1.125rem; }
.md-body .cm-line.md-quote { padding-inline-start: .8rem; border-inline-start: 3px solid var(--ui-border-accented); color: var(--ui-text); }
.md-body s { color: var(--ui-text-muted); }
.md-body .md-task {
  display: inline-flex;
  justify-content: center;
  align-items: center;
  width: 44px;
  height: 44px;
  margin-inline: -12px -10px;
  vertical-align: middle;
  cursor: pointer;
}
.md-body .md-task input {
  min-block-size: 0;
  min-inline-size: 0;
  width: 1.1rem;
  height: 1.1rem;
  accent-color: var(--ui-primary);
  cursor: pointer;
}
.md-body a, .md-body .md-link { color: var(--ui-primary); cursor: pointer; text-decoration: underline; text-underline-offset: .2em; }
.md-body .md-link { text-align: start; font: inherit; min-inline-size: 0; min-block-size: 0; display: inline; }
.md-body .md-missing { color: var(--ui-text-muted); text-decoration-style: dashed; }
.md-body .md-link:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.md-body .cm-editor .cm-tooltip-autocomplete {
  max-width: min(22rem, 90vw);
  overflow: hidden;
  background-color: var(--ui-bg);
  color: var(--ui-text-highlighted);
  border: 1px solid var(--ui-border-accented);
  border-radius: .75rem;
}
.md-body .cm-editor .cm-tooltip-autocomplete > ul { font-family: inherit; max-height: min(15rem, 40dvh); }
.md-body .cm-editor .cm-tooltip-autocomplete > ul > li {
  padding: .5rem .8rem;
  min-height: 44px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  white-space: normal;
  overflow-wrap: anywhere;
}
.md-body .cm-editor .cm-tooltip-autocomplete > ul > li[aria-selected] { background-color: var(--ui-bg-elevated); color: inherit; }
.md-body .cm-completionDetail { color: var(--ui-text-muted); font: inherit; font-size: .8125rem; margin: 0; }
.md-body .md-bullet { font-size: 0; }
.md-body .md-bullet::before { content: '•'; font-size: 1rem; }
.md-body code, .md-body .cm-line.md-raw { background: var(--ui-bg-elevated); font: .9em/1.6 var(--font-mono); }
.md-body code { padding: .08rem .25rem; border-radius: .25rem; }
.md-body .cm-line.md-raw { padding-inline: .5rem; }
.md-body .md-table { max-width: 100%; overflow-x: auto; cursor: text; }
.md-body .md-table :is(td, th) { padding: .25rem .75rem; border: 1px solid var(--ui-border); text-align: start; }
@media (width < 760px) {
  .md-body .cm-editor { font-size: 16px; }
}
</style>
