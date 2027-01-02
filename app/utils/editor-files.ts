import { isolateHistory } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import { Facet, Prec, StateEffect, StateField, type EditorState } from '@codemirror/state'
import { Decoration, EditorView, keymap, WidgetType } from '@codemirror/view'
import { createVNode, render, type AppContext } from 'vue'
import { entryFileTokens, inTableCell, type EntryFile } from '#shared/entry-links'
import { fileKey, isPicture, type FileInfo } from '#shared/files'
import AttachmentBlock from '~/components/AttachmentBlock.vue'
import { searchOverlaps, searchState } from './editor-find'

export type FileBlock = { name: string, file?: FileInfo, loading?: boolean, progress?: number, error?: string, retryable?: boolean }
type Controls = {
  context: AppContext
  lookup: (name: string) => FileBlock
  upload: (id: string) => FileBlock
  cancel: (id: string) => void
  retry: (id: string) => void
  resolve: (name: string) => void
  removed: (view: EditorView) => void
  open: (images: FileInfo[], index: number) => void
}

export const fileChange = StateEffect.define<{ add?: { ids: string[], at: number }, remove?: string, drop?: number | null }>()

class Line extends WidgetType {
  toDOM() {
    const line = document.createElement('div')
    line.className = 'md-file-line'
    return line
  }
}

// Контейнером владеет CodeMirror, содержимым и меню — тот же Vue, что у страницы.
class FileWidget extends WidgetType {
  constructor(
    readonly controls: Controls, readonly target: EntryFile | string, readonly data: FileBlock, readonly readOnly: boolean,
  ) { super() }

  override eq(other: FileWidget) {
    const a = this.target
    const b = other.target
    const equal = typeof a === 'string' || typeof b === 'string' ? a === b : a.from === b.from && a.to === b.to
    return equal && this.readOnly === other.readOnly && this.data.name === other.data.name && this.data.file?.id === other.data.file?.id
      && this.data.error === other.data.error && this.data.progress === other.data.progress && this.data.loading === other.data.loading
  }

  toDOM(view: EditorView) {
    const box = document.createElement('div')
    box.className = 'md-file-block'
    box.contentEditable = 'false'
    this.updateDOM(box, view)
    return box
  }

  override updateDOM(box: HTMLElement, view: EditorView) {
    const { controls, target, data } = this
    const block = createVNode(AttachmentBlock, {
      ...data,
      readOnly: this.readOnly,
      onRetry: () => typeof target === 'string' ? controls.retry(target) : controls.resolve(data.name),
      onRemove: () => {
        if (view.state.readOnly) return
        if (typeof target === 'string') return controls.cancel(target)
        if (removeBlock(view, target)) controls.removed(view)
      },
      onOpen: () => {
        if (typeof target === 'string') return
        const pictures: FileInfo[] = []
        let index = 0
        for (const token of entryFileTokens(view.state.doc.toString())) {
          const image = controls.lookup(token.name).file
          if (!image || !isPicture(image)) continue
          if (target.from === token.from) index = pictures.length
          pictures.push(image)
        }
        if (pictures.length) controls.open(pictures, index)
      },
    } satisfies InstanceType<typeof AttachmentBlock>['$props'])
    block.appContext = controls.context
    render(block, box)
    return true
  }

  override destroy(box: HTMLElement) { render(null, box) }
}

function removeBlock(view: EditorView, token: EntryFile) {
  const { doc } = view.state
  let { from, to } = token
  if (doc.sliceString(from, to) !== `![[${token.name}]]`) return false
  const line = doc.lineAt(from)
  if (line.from === from && line.to === to) {
    if (to < doc.length) to++
    else if (from) from--
  }
  view.dispatch({ changes: { from, to }, userEvent: 'delete', annotations: isolateHistory.of('full') })
  return true
}

const fileControls = Facet.define<Controls, Controls | undefined>({ combine: inputs => inputs[0] })

export function tableFile(view: EditorView, token: EntryFile) {
  const controls = view.state.facet(fileControls)
  if (controls) return new FileWidget(controls, token, controls.lookup(token.name), view.state.readOnly)
}

export function editorFiles(controls: Controls) {
  function display(state: EditorState, tokens: EntryFile[], slots: Map<string, number>, drop: number | null) {
    const { doc } = state
    const standalone = tokens.filter(token => !inTableCell(syntaxTree(state).resolveInner(token.from, 1)))
    const ranges = standalone.filter(token => !searchOverlaps(state, token.from, token.to)).map((token) => {
      const row = doc.lineAt(token.from)
      const widget = new FileWidget(controls, token, controls.lookup(token.name), state.readOnly)
      return Decoration.replace({
        widget, block: true, inclusiveStart: token.from === row.from, inclusiveEnd: token.to === row.to,
      }).range(token.from, token.to)
    })
    // У отдельного блока нет видимого курсора на границах разметки.
    // Стрелка переходит сразу до или после строки вместе с переводом строки.
    const runs: { from: number, to: number }[] = []
    for (const { from, to } of standalone) {
      const line = doc.lineAt(from)
      const start = from === line.from && from ? from - 1 : from
      const end = to === line.to && to < doc.length ? to + 1 : to
      const prev = runs.at(-1)
      if (prev && prev.to > start) prev.to = end
      else runs.push({ from: start, to: end })
    }
    const atomic = Decoration.set(runs.map(({ from, to }) => Decoration.mark({}).range(from, to)))
    const extras = []
    for (const [id, at] of slots) {
      const widget = new FileWidget(controls, id, controls.upload(id), state.readOnly)
      extras.push(Decoration.widget({ widget, block: true, side: 1 }).range(at))
    }
    if (drop !== null) extras.push(Decoration.widget({ widget: new Line(), block: true, side: 2 }).range(drop))
    const blocks = Decoration.set(ranges.concat(extras), true)
    return { blocks, tokens, slots, drop, atomic }
  }

  // У незавершённых файлов есть только позиция в документе. Любая правка,
  // в том числе из другого окна, сдвигает её тем же ChangeSet, что и курсор.
  const field = StateField.define<ReturnType<typeof display>>({
    create: state => display(state, entryFileTokens(state.doc.toString()), new Map(), null),
    update(value, tr) {
      const effect = tr.effects.find(e => e.is(fileChange))
      const { state, startState } = tr
      if (!tr.docChanged && !effect && startState.readOnly === state.readOnly
        && startState.field(searchState, false)?.query === state.field(searchState, false)?.query) return value
      const slots = new Map<string, number>()
      for (const [id, pos] of value.slots) {
        if (effect?.value.remove !== id) slots.set(id, tr.changes.mapPos(pos, 1))
      }
      const add = effect?.value.add
      if (add) for (const id of add.ids) slots.set(id, add.at)
      const tokens = tr.docChanged ? entryFileTokens(tr.newDoc.toString()) : value.tokens
      const drop = state.readOnly ? null : effect?.value.drop === undefined ? (tr.docChanged ? null : value.drop) : effect.value.drop
      return display(state, tokens, slots, drop)
    },
    provide: f => [EditorView.decorations.from(f, value => value.blocks), EditorView.atomicRanges.of(v => v.state.field(f).atomic)],
  })

  function erase(view: EditorView, back: boolean) {
    const { state } = view
    if (state.readOnly) return false
    const { empty, head } = state.selection.main
    if (!empty || state.selection.ranges.length > 1) return false
    const line = state.doc.lineAt(head)
    const near = state.field(field).tokens.find(({ from, to }) => back
      ? to === head || (head === line.from && to === head - 1)
      : from === head || (head === line.to && from === head + 1))
    return near ? removeBlock(view, near) : false
  }

  const extension = [fileControls.of(controls), field, Prec.highest(keymap.of([
    { key: 'Backspace', run: view => erase(view, true) },
    { key: 'Delete', run: view => erase(view, false) },
  ])), EditorView.domEventHandlers({
    beforeinput(event, view) {
      if (event.inputType === 'deleteContentBackward') return erase(view, true)
      if (event.inputType === 'deleteContentForward') return erase(view, false)
      return false
    },
  })]

  function complete(view: EditorView, id: string, file: FileInfo) {
    const { doc, selection } = view.state
    const { tokens, slots } = view.state.field(field)
    const pos = slots.get(id)
    if (pos === undefined) return
    const at = tokens.find(t => t.from < pos && t.to > pos)?.to ?? pos
    const line = doc.lineAt(at)
    const insert = (at > line.from ? '\n' : '') + `![[${file.name}]]` + (at < line.to || at === doc.length ? '\n' : '')
    const follow = !view.state.readOnly && selection.main.empty && selection.main.head === at
    view.dispatch({
      changes: { from: at, insert }, userEvent: 'input.upload', effects: fileChange.of({ remove: id }),
      selection: follow ? { anchor: at + insert.length + (at === line.to && at < doc.length ? 1 : 0) } : undefined,
      scrollIntoView: follow && view.hasFocus, annotations: isolateHistory.of('full'),
    })
  }

  return {
    extension, complete,
    drop: (view: EditorView) => view.state.field(field).drop,
    names: (view: EditorView) => new Set(view.state.field(field).tokens.map(t => fileKey(t.name))),
  }
}
