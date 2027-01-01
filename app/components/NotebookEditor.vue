<script setup lang="ts">
import { closeCompletion } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, isolateHistory, redo } from '@codemirror/commands'
import { Annotation, Compartment, EditorState, Transaction, type ChangeSet } from '@codemirror/state'
import { EditorView, keymap, placeholder } from '@codemirror/view'
import type { FileInfo } from '#shared/files'
import type { EntryBinding, EntryLink, EntrySuggestions } from '#shared/planner'
import { bindingsIn, editorLinks, linkIndex, refreshLinks, type FollowLink } from '~/utils/editor-links'
import { editorChanges } from '~/utils/editor-changes'
import { markdownDisplay } from '~/utils/editor-markdown'
import { fileChange } from '~/utils/editor-files'
import { findHighlights, searchState, type NoteMatches } from '~/utils/editor-find'
import { noteHeadings, readHeadings, type NoteHeading } from '~/utils/editor-headings'
import { editorCode } from '~/utils/editor-code'
import '~/assets/css/editor-code.css'

const props = defineProps<{
  text: string, label: string, autofocus?: boolean, links: EntryLink[], chosen?: EntryBinding[], files?: FileInfo[], quick?: boolean
  noteTitle?: string, desktop: boolean, readOnly?: boolean
}>()
const emit = defineEmits<{
  edit: [patch: { body: string, links: EntryBinding[] }], follow: [link: FollowLink], uploading: [value: boolean]
}>()
const api = useNoteApi()
const root = useTemplateRef('root')
const active = ref(false)
const fromServer = Annotation.define<boolean>()
const mode = new Compartment()
const viewing = [
  EditorState.readOnly.of(true),
  EditorView.editable.of(false),
  EditorView.contentAttributes.of({ tabindex: '0' }),
  // readOnly проверяют команды CodeMirror, прямые изменения защищаем здесь.
  EditorState.transactionFilter.of(tr => !tr.docChanged || tr.annotation(fromServer)
    || tr.isUserEvent('input.task') || tr.isUserEvent('input.upload') ? tr : []),
]
const instance = shallowRef<EditorView>()
const attachments = useEditorFiles(() => instance.value, value => emit('uploading', value))
const { viewer } = attachments
let separator = /\r\n?|\n/.exec(props.text)?.[0] ?? '\n'
const finder = useTemplateRef('finder')
const matches = shallowRef<NoteMatches>()
const headings = shallowRef<NoteHeading[]>([])
let cancelRead: (() => void) | undefined

function updateHeadings(view: EditorView) {
  cancelRead?.()
  cancelRead = readHeadings(view, (state) => {
    headings.value = noteHeadings(state, state.field(linkIndex))
  })
}

const buttons = [
  { title: 'Ссылка на запись', symbol: '[[ ]]', prefix: '[[', suffix: ']]' },
  { title: 'Дело', symbol: '☑', prefix: '- [ ] ' },
  { title: 'Список', symbol: '•', prefix: '- ' },
  { title: 'Заголовок', symbol: 'H', prefix: '## ' },
  { title: 'Жирный', symbol: 'B', prefix: '**', suffix: '**' },
  { title: 'Цитата', symbol: '❝', prefix: '> ' },
]

function apply(prefix: string, suffix?: string) {
  const view = instance.value
  if (!view || view.state.readOnly) return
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
  if (view.state.readOnly) return false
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

function appendTask() {
  const view = instance.value
  if (!view || view.state.readOnly) return
  const { doc } = view.state
  const last = doc.line(doc.lines)
  const insert = last.text === '- [ ] ' ? '' : (last.length ? '\n' : '') + '- [ ] '
  view.dispatch({ changes: { from: doc.length, insert }, selection: { anchor: doc.length + insert.length },
    scrollIntoView: true, userEvent: 'input' })
  view.focus()
}

function startEditing() { instance.value?.focus() }
function finish() { instance.value?.contentDOM.blur() }
function find(opener: HTMLElement) { finder.value?.open(opener) }
function closeFind() { finder.value?.close(false) }
defineExpose({ startEditing, finish, find, closeFind, appendTask, pickFiles: attachments.pickFiles, paste: attachments.paste, drag: attachments.drag })

function chosenLinks() {
  const known = new Map(props.links.map(item => [item.targetId, item]))
  return props.chosen?.map(({ at, targetId }) => ({ title: null, area: null, ...known.get(targetId), at, targetId })) ?? []
}

function state() {
  return EditorState.create({
    doc: props.text,
    extensions: [
      history(), editorLinks({
        open: link => emit('follow', link),
        find: (query, signal) => api<EntrySuggestions>('/planner/links?' + new URLSearchParams({ query }), { signal }),
      }, props.chosen?.length ? chosenLinks() : props.links),
      props.noteTitle === undefined ? [] : [searchState, findHighlights, editorCode],
      markdownDisplay, EditorView.lineWrapping, placeholder('Пишите здесь…'),
      props.quick ? [] : attachments.extension,
      EditorView.contentAttributes.of({ 'aria-label': props.label, lang: 'ru', spellcheck: 'true' }),
      mode.of(props.readOnly ? viewing : []),
      keymap.of([
        { key: 'Mod-Shift-z', run: redo, preventDefault: true },
        { key: 'Mod-b', run: () => { apply('**', '**'); return true } },
        { key: 'Escape', run: () => { finish(); return true } },
        { key: 'Enter', run: continueList }, ...defaultKeymap, ...historyKeymap,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.focusChanged) active.value = update.view.hasFocus
        if (props.noteTitle !== undefined) {
          matches.value = update.state.field(searchState)
          if (update.docChanged || update.startState.field(linkIndex) !== update.state.field(linkIndex)) updateHeadings(update.view)
        }
        if (update.docChanged && !props.quick) attachments.changed()
        if (update.transactions.some(tr => !tr.annotation(fromServer)
          && (tr.docChanged || tr.startState.field(linkIndex) !== tr.state.field(linkIndex)))) emit('edit', {
          body: update.state.doc.sliceString(0, undefined, separator), links: bindingsIn(update.state),
        })
      }),
    ],
  })
}

function keepScroll(view: EditorView, changes?: ChangeSet) {
  let scroller = root.value?.parentElement
  while (scroller && !scroller.scrollTop) scroller = scroller.parentElement
  if (!scroller) return
  const outer = scroller
  const scrollTop = outer.scrollTop
  const height = outer.getBoundingClientRect().top - view.documentTop
  if (height < 0 || height >= view.contentHeight) return
  const line = view.lineBlockAtHeight(height)
  const anchor = changes?.mapPos(line.from, 1) ?? line.from
  const offset = line.top - height
  return () => {
    const { doc } = view.state
    view.requestMeasure({
      read: editor => editor.state.doc === doc
        ? editor.documentTop + editor.lineBlockAt(anchor).top - outer.getBoundingClientRect().top - offset
        : 0,
      write: delta => { if (outer.scrollTop === scrollTop) outer.scrollTop += delta },
    })
  }
}

onMounted(() => {
  attachments.remember(props.files ?? [])
  const view = new EditorView({ parent: root.value!, state: state() })
  instance.value = view
  if (props.noteTitle !== undefined) {
    matches.value = view.state.field(searchState)
    updateHeadings(view)
  }
  if (!props.quick) attachments.changed()
  if (props.autofocus && !view.state.readOnly) view.focus()
})
watch(() => props.readOnly, (readOnly) => {
  const view = instance.value
  if (!view) return
  const restoreScroll = keepScroll(view)
  if (readOnly) {
    closeCompletion(view)
    finish()
  }
  view.dispatch({ effects: mode.reconfigure(readOnly ? viewing : []) })
  restoreScroll?.()
})
watch([() => props.text, () => props.links, () => props.files], ([text, links, files], [, oldLinks, oldFiles]) => {
  const view = instance.value
  if (!view) return
  separator = /\r\n?|\n/.exec(text)?.[0] ?? separator
  const anchor = view.hasFocus ? view.state.selection.main.from : Math.floor((view.viewport.from + view.viewport.to) / 2)
  const changes = editorChanges(view.state.doc, text.replace(/\r\n?/g, '\n'), anchor)
  if (changes.empty && links === oldLinks && files === oldFiles) return
  if (files !== oldFiles) attachments.remember(files ?? [])
  // CodeMirror удерживает позицию внешней прокрутки, пока редактор в фокусе.
  const restoreScroll = changes.empty || view.hasFocus ? undefined : keepScroll(view, changes)
  view.dispatch({
    changes,
    effects: [refreshLinks.of(links === oldLinks ? chosenLinks() : links), fileChange.of({})],
    annotations: [fromServer.of(true), Transaction.addToHistory.of(false), isolateHistory.of('full')],
  })
  restoreScroll?.()
})
onBeforeUnmount(() => {
  cancelRead?.()
  instance.value?.destroy()
})
</script>

<template>
  <div ref="root" class="md-body" data-testid="notebook-editor" />
  <template v-if="instance && noteTitle !== undefined && matches">
    <Teleport to="#entry-outline">
      <NotebookOutline v-if="headings.length >= 3" :view="instance" :items="headings" :desktop="desktop" />
    </Teleport>
    <NotebookFind ref="finder" :view="instance" :title="noteTitle" :matches="matches" />
  </template>
  <input v-if="!quick && !readOnly" ref="attachmentPicker" hidden type="file" multiple @change="attachments.picked">
  <AttachmentViewer v-if="viewer" v-model:index="viewer.index" :images="viewer.images" @close="viewer = undefined" />
  <Teleport defer to="#entry-toolbar">
    <div v-if="active && !readOnly" role="toolbar" aria-label="Оформление" class="flex justify-around border-t border-default bg-default min-[760px]:hidden">
      <UButton
        v-for="item of buttons" :key="item.title" variant="ghost" color="neutral" class="size-11 justify-center px-0 text-base"
        :class="item.symbol === 'B' && 'font-bold'" :aria-label="item.title"
        @pointerdown.prevent @click="apply(item.prefix, item.suffix)"
      >{{ item.symbol }}</UButton>
    </div>
  </Teleport>
</template>

<style>
.md-body .cm-editor {
  color: var(--ui-text);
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
.md-body .md-file-block { display: flow-root; overflow-anchor: none; }
.md-body .md-file-block:has(> .attachment-row) + .md-file-block > .attachment-row { margin-top: 0; }
.md-body .md-file-line { position: relative; pointer-events: none; }
.md-body .md-file-line::after { position: absolute; inset: 1px 0 auto; height: 3px; border-radius: 2px; content: ''; background: var(--ui-primary); }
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
.md-body .cm-content { min-width: 0; }
.md-body .cm-line.md-raw { padding-inline: .5rem; }
.md-body .md-table { max-width: 100%; min-width: 0; overflow-x: auto; cursor: text; }
.md-body .md-table table { width: max-content; white-space: nowrap; }
.md-body .md-table :is(td, th) { padding: .375rem .6875rem; border: 1px solid var(--ui-border); text-align: start; }
@media (width < 760px) {
  .md-body .cm-editor { font-size: 16px; }
}
</style>
