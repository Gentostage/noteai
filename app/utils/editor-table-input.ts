import { isolateHistory, redo, undo } from '@codemirror/commands'
import type { EditorView } from '@codemirror/view'
import { editorChanges } from './editor-changes'
import { bindEditorLink, linkIndex } from './editor-links'
import { cellOffset, editCell, type EditorTable } from './editor-table'
import { tableAction, type TableAction } from './editor-table-actions'

type Action = TableAction | 'next' | 'appendRow' | 'appendColumn'
type Host = {
  view: EditorView
  model: EditorTable
  activate: (row: number, col: number, edge?: 'start' | 'end') => void
  close: () => void
  composition: (active: boolean) => void
}

// У ячейки нет собственного документа или истории. Пока IME не закончила
// подбор символов, браузер сохраняет управление вводом и выделением.
export class TableInput {
  readonly field = document.createElement('textarea')
  private anchor?: number
  composing = false
  writing = false
  row = 0
  col = 0

  constructor(readonly host: Host) {
    const field = this.field
    field.className = 'md-table-input'
    field.rows = 1
    field.addEventListener('keydown', event => this.key(event))
    field.addEventListener('beforeinput', event => {
      if (!this.composing) this.anchor = this.offset(field.selectionStart)
      if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
        event.preventDefault()
        this.history(event.inputType === 'historyRedo')
      }
      if (!event.isComposing && event.inputType === 'insertLineBreak') {
        event.preventDefault()
        this.nextRow()
      }
    })
    field.addEventListener('paste', event => {
      const value = event.clipboardData?.getData('text/plain')
      if (event.defaultPrevented || !value) return
      event.preventDefault()
      this.anchor = this.offset(field.selectionStart)
      field.setRangeText(value.replace(/\r\n?|\n/g, ' '), field.selectionStart, field.selectionEnd, 'end')
      this.commit('input.paste')
    })
    field.addEventListener('compositionstart', () => {
      this.anchor = this.offset(field.selectionStart)
      this.composing = true
      host.composition(true)
    })
    field.addEventListener('compositionend', () => this.finish())
    field.addEventListener('blur', () => this.finish())
    field.addEventListener('input', event => {
      if (!this.composing && !(event as InputEvent).isComposing) this.commit('input.type')
      else this.fit()
    })
  }

  private offset(pos: number) {
    return Math.max(0, pos - (this.field.value.length - this.field.value.trimStart().length))
  }

  selection() {
    const cell = this.host.model.rows[this.row]![this.col]!
    return {
      from: cellOffset(cell, this.offset(this.field.selectionStart)),
      to: cellOffset(cell, this.offset(this.field.selectionEnd)),
    }
  }

  finish() {
    if (!this.composing) return
    this.composing = false
    this.commit('input.type.compose')
    this.host.composition(false)
  }

  fit() {
    const field = this.field
    field.style.height = '0px'
    field.style.height = field.scrollHeight + 'px'
  }

  setValue(value: string) {
    const field = this.field
    if (this.writing || this.composing || value === field.value) return
    const { selectionStart, selectionEnd, selectionDirection } = field
    const changes = editorChanges(field.value, value, selectionStart)
    const start = changes.mapPos(selectionStart, 1)
    field.value = value
    field.setSelectionRange(start, Math.max(start, changes.mapPos(selectionEnd, -1)), selectionDirection)
    this.fit()
  }

  private commit(event: string) {
    const { model, view } = this.host
    if (view.state.readOnly || !this.field.isConnected) return
    this.setValue(this.field.value.replace(/\n/g, ' '))
    this.fit()
    // Внешние пробелы ячейки — часть разметки. Пробел в конце набираемого слова
    // остаётся в поле до следующей буквы и не накапливается в Markdown.
    const start = this.offset(this.field.selectionStart)
    const anchor = Math.min(this.anchor ?? start, start)
    this.anchor = undefined
    const changes = view.state.changes(editCell(model, this.row, this.col, this.field.value.trim(), anchor))
    if (changes.empty) return
    this.writing = true
    try {
      view.dispatch({ changes, userEvent: event, annotations: event === 'input.type' ? [] : isolateHistory.of('full') })
    }
    finally { this.writing = false }
  }

  action(action: Action) {
    const { model, view } = this.host
    if (view.state.readOnly || this.composing) return
    if (action === 'next') return this.step(1, true)
    const row = action === 'appendRow' ? model.rows.length - 1 : this.row
    const col = action === 'appendColumn' ? model.align.length - 1 : this.col
    const cmd = action === 'appendRow' ? 'below' : action === 'appendColumn' ? 'right' : action
    const result = tableAction(model, row, col, cmd)
    if (!result) return
    const links = Array.from(view.state.field(linkIndex).values())
    const effects = (result.moves ?? []).flatMap(({ from, to, target }) => links
      .filter(link => from <= link.at && link.at < to)
      .map(link => bindEditorLink.of({ ...link, at: target + link.at - from })))
    const remove = cmd === 'deleteTable'
    const changes = view.state.changes(result.changes)
    if (remove) this.host.close()
    view.dispatch({ changes, effects, annotations: isolateHistory.of('full'), userEvent: 'input.table',
      selection: remove ? { anchor: changes.mapPos(model.from) } : undefined })
    if (remove) view.focus()
    else this.host.activate(result.row, result.col)
  }

  private history(forward: boolean) {
    const { view } = this.host
    if (view.state.readOnly || this.composing) return
    if (forward) redo(view)
    else undo(view)
    if (this.field.isConnected) this.field.focus({ preventScroll: true })
    else view.focus()
  }

  private leave(before: boolean) {
    const { model, view } = this.host
    const { doc } = view.state
    const edge = before ? model.from : model.to
    const line = doc.lineAt(edge)
    // В GFM даже строка без вертикальной черты продолжает таблицу. Между
    // новым абзацем и последней строкой оставляем одну пустую строку.
    let insert = ''
    let at = line.from
    if (before) {
      if (line.number === 1) insert = '\n\n'
      else if (line.number > 2 && !doc.line(line.number - 1).text.trim()) at = doc.line(line.number - 2).to
      else at = line.from - 1
    }
    else if (line.number === doc.lines) {
      insert = '\n\n'
      at = edge + 2
    }
    else {
      const next = doc.line(line.number + 1)
      if (next.length && next.text.trim()) at = next.from
      else if (next.number < doc.lines) at = next.to + 1
      else {
        insert = '\n'
        at = doc.length + 1
      }
    }
    this.host.close()
    view.dispatch({ changes: insert ? { from: edge, insert } : undefined,
      selection: { anchor: at }, scrollIntoView: true, userEvent: insert ? 'input' : 'select' })
    view.focus()
  }

  private step(delta: number, tab = false) {
    const { model } = this.host
    const cols = model.align.length
    const index = this.row * cols + this.col + delta
    if (index >= model.rows.length * cols && tab) {
      this.action('below')
      this.host.activate(this.row, 0)
    }
    else if (index < 0 || index >= model.rows.length * cols) this.leave(index < 0)
    else this.host.activate(Math.floor(index / cols), index % cols, delta < 0 ? 'end' : 'start')
  }

  private nextRow() {
    if (this.row + 1 === this.host.model.rows.length) this.action('below')
    else this.host.activate(this.row + 1, this.col)
  }

  private key(event: KeyboardEvent) {
    const { key, ctrlKey, metaKey, shiftKey, altKey, code } = event
    if (this.composing || event.isComposing || event.keyCode === 229 || altKey) return
    const { field } = this
    const empty = field.selectionStart === field.selectionEnd
    const start = empty && field.selectionStart === 0
    const end = empty && field.selectionEnd === field.value.length
    if ((metaKey || ctrlKey) && (code === 'KeyZ' || code === 'KeyY')) this.history(shiftKey || code === 'KeyY')
    else if (metaKey || ctrlKey) return
    else if (key === 'Tab') this.step(shiftKey ? -1 : 1, true)
    else if (key === 'Enter') this.nextRow()
    else if (key === 'Escape') {
      this.host.close()
      this.host.view.focus()
    }
    else if (shiftKey) return
    else if (key === 'ArrowLeft' && start) this.step(-1)
    else if (key === 'ArrowRight' && end) this.step(1)
    else if (key === 'ArrowUp' && start) this.step(-this.host.model.align.length)
    else if (key === 'ArrowDown' && end) this.step(this.host.model.align.length)
    else return
    event.preventDefault()
    event.stopPropagation()
  }
}
