<script setup lang="ts">
import { closeCompletion } from '@codemirror/autocomplete'
import { syntaxTreeAvailable } from '@codemirror/language'
import { defaultKeymap, history, historyKeymap, isolateHistory, redo } from '@codemirror/commands'
import { Annotation, Compartment, EditorState, Transaction, type ChangeSet, type EditorSelection } from '@codemirror/state'
import { EditorView, keymap, placeholder } from '@codemirror/view'
import type { FileInfo } from '#shared/files'
import type { EntryBinding, EntryLink, EntrySuggestions, LinkHeadings } from '#shared/planner'
import { bindingsIn, editorLinks, linkIndex, refreshLinks, type FollowLink } from '~/utils/editor-links'
import { applyEditorChanges, editorChanges } from '~/utils/editor-changes'
import { markdownDisplay } from '~/utils/editor-markdown'
import { fileChange } from '~/utils/editor-files'
import { findHighlights, searchState, type NoteMatches } from '~/utils/editor-find'
import { editorEntryHeadings, noteHeadings, readHeadings, type NoteHeading } from '~/utils/editor-headings'
import { editorCode } from '~/utils/editor-code'
import { calloutContext } from '~/utils/editor-callouts'
import { editorCommandKeymap } from '~/utils/editor-commands'
import { slashPlaceholder } from '~/utils/editor-slash'
import { tableOptions } from '~/utils/editor-table-view'
import '~/assets/css/editor-table.css'
import { findEntryHeading } from '#shared/entry-headings'
import { editorFold, scrollToHeading } from '~/utils/editor-fold'
import '~/assets/css/editor-fold.css'
import '~/assets/css/editor-code.css'

const props = defineProps<{
  text: string, label: string, autofocus?: boolean, links: EntryLink[], chosen?: EntryBinding[], files?: FileInfo[], quick?: boolean
  noteTitle?: string, heading?: string, hasTemplates?: boolean, desktop: boolean, readOnly?: boolean
}>()
const emit = defineEmits<{
  extract: [from: number, to: number], template: [from: number, to: number]
  edit: [patch: { body: string, links: EntryBinding[] }], follow: [link: FollowLink], uploading: [value: boolean], composition: [active: boolean]
}>()
const api = useNoteApi()
const root = useTemplateRef('root')
const active = ref(false)
const selection = shallowRef<EditorSelection>()
const context = getCurrentInstance()!.appContext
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
let source = props.text
let separator = /\r\n?|\n/.exec(props.text)?.[0] ?? '\n'
const finder = useTemplateRef('finder')
const matches = shallowRef<NoteMatches>()
const headings = shallowRef<NoteHeading[]>([])
let cancelRead: (() => void) | undefined

function updateHeadings(view: EditorView) {
  cancelRead?.()
  if (!syntaxTreeAvailable(view.state)) headings.value = []
  cancelRead = readHeadings(view, (state) => {
    headings.value = noteHeadings(state, state.field(linkIndex))
  })
}

const toast = useToast()
let cancelJump: (() => void) | undefined
function jump(label: string) {
  const view = instance.value
  if (!view) return
  cancelJump?.()
  cancelJump = readHeadings(view, (state) => {
    const match = findEntryHeading(editorEntryHeadings(state), label)
    if (match) scrollToHeading(view, match.from)
    else {
      view.dom.closest('[data-entry-scroll]')?.scrollTo(0, 0)
      toast.add({ title: 'Заголовок не найден. Открыто начало записи.' })
    }
  })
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
defineExpose({ jump, startEditing, finish, find, closeFind, appendTask, pickFiles: attachments.pickFiles, paste: attachments.paste, drag: attachments.drag })

function chosenLinks() {
  const known = new Map(props.links.map(item => [item.targetId, item]))
  return props.chosen?.map(({ at, targetId, headingAt }) => ({ title: null, area: null, ...known.get(targetId), at, targetId, headingAt })) ?? []
}

function extract(view: EditorView) {
  const { from, to } = view.state.selection.main
  if (from < to) emit('extract', from, to)
}

const complete = useEditorCompletions({
  note: () => props.noteTitle !== undefined, pickFiles: attachments.pickFiles,
  hasTemplates: () => !!props.hasTemplates, chooseTemplate: (from, to) => emit('template', from, to),
}, props)

function state() {
  return EditorState.create({
    doc: props.text,
    extensions: [
      history(), editorLinks({
        open: link => emit('follow', link),
        headings: (id, signal) => api<LinkHeadings>('/planner/links?' + new URLSearchParams({ id }), { signal }),
        find: (query, signal) => api<EntrySuggestions>('/planner/links?' + new URLSearchParams({ query }), { signal }),
      }, props.chosen?.length ? chosenLinks() : props.links),
      complete,
      props.noteTitle === undefined ? [] : [searchState, findHighlights, editorCode],
      tableOptions.of({ context, desktop: () => props.desktop, composition: active => emit('composition', active) }),
      calloutContext.of(context), markdownDisplay, EditorView.lineWrapping,
      props.quick ? placeholder('Пишите здесь…') : [editorFold, slashPlaceholder(() => props.desktop), attachments.extension],
      EditorView.contentAttributes.of({ 'aria-label': props.label, lang: 'ru', spellcheck: 'true' }),
      mode.of(props.readOnly ? viewing : []),
      keymap.of([
        { key: 'Mod-Shift-z', run: redo, preventDefault: true },
        { key: 'Escape', run: () => { finish(); return true } },
        ...editorCommandKeymap, ...defaultKeymap, ...historyKeymap,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.selectionSet || update.docChanged) selection.value = update.state.selection
        if (update.focusChanged) active.value = update.view.hasFocus
        if (props.noteTitle !== undefined) {
          matches.value = update.state.field(searchState)
          if (update.docChanged || update.startState.field(linkIndex) !== update.state.field(linkIndex)) updateHeadings(update.view)
        }
        if (update.docChanged && !props.quick) attachments.changed()
        if (update.transactions.some(tr => !tr.annotation(fromServer)
          && (tr.docChanged || tr.startState.field(linkIndex) !== tr.state.field(linkIndex)))) {
          source = applyEditorChanges(source, update.changes, separator)
          emit('edit', { body: source, links: bindingsIn(update.state) })
        }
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
  if (props.heading) jump(props.heading)
  if (props.noteTitle !== undefined) {
    matches.value = view.state.field(searchState)
    updateHeadings(view)
  }
  if (!props.quick) attachments.changed()
  if (props.autofocus && !view.state.readOnly) view.focus()
})
watch(() => props.desktop, () => instance.value?.dispatch({ effects: fileChange.of({}) }))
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
  source = text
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
  cancelJump?.()
})
</script>

<template>
  <div ref="root" class="md-body" data-testid="notebook-editor" />
  <template v-if="instance && noteTitle !== undefined && matches">
    <Teleport to="#entry-outline">
      <NotebookOutline v-if="headings.length >= 3" :view="instance" :items="headings" :desktop="desktop" />
    </Teleport>
    <NotebookFind ref="finder" :view="instance" :title="noteTitle" :matches="matches" :read-only="readOnly" />
  </template>
  <input v-if="!quick && !readOnly" ref="attachmentPicker" hidden type="file" multiple @change="attachments.picked">
  <AttachmentViewer v-if="viewer" v-model:index="viewer.index" :images="viewer.images" @close="viewer = undefined" />
  <NotebookLinkPreview v-if="instance && desktop" :view="instance" />
  <NotebookToolbar
    v-if="instance" :view="instance" :desktop="desktop" :note="noteTitle !== undefined" :quick="quick"
    :read-only="readOnly" :active="active" :extract="extract" :selection="selection ?? instance.state.selection"
  />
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
@media (width < 760px) {
  .md-body .cm-editor { font-size: 16px; }
}
</style>
