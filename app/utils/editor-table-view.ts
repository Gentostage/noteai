import { Facet, type EditorState, type Text } from '@codemirror/state'
import { WidgetType, type EditorView } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'
import { createVNode, render, type AppContext } from 'vue'
import NotebookTableControls from '~/components/NotebookTableControls.vue'
import { editorChanges } from './editor-changes'
import { searchState } from './editor-find'
import { linkIndex } from './editor-links'
import { clearCell, showCell } from './editor-table-content'
import { TableInput } from './editor-table-input'
import { parseTable, type EditorTable } from './editor-table'

type Options = { context: AppContext, desktop: () => boolean, composition: (active: boolean) => void }
export const tableOptions = Facet.define<Options, Options>({ combine: options => options[0]! })

class TableView {
  readonly root = document.createElement('div')
  private readonly grid = this.root.appendChild(document.createElement('div'))
  private readonly table = this.grid.appendChild(document.createElement('table'))
  private readonly controls = this.grid.appendChild(document.createElement('div'))
  private readonly body = this.table.createTBody()
  private readonly input = new TableInput(this)
  private active?: HTMLTableCellElement

  constructor(readonly view: EditorView, public model: EditorTable) {
    this.root.className = 'md-table'
    this.root.contentEditable = 'false'
    this.grid.className = 'md-table-grid'
    this.table.addEventListener('keydown', (event) => {
      if (event.target !== this.table || this.view.state.readOnly || (event.key !== 'Enter' && event.key !== 'F2')) return
      event.preventDefault()
      this.activate(0, 0)
    })
    this.table.addEventListener('click', event => {
      if (this.view.state.readOnly || !(event.target instanceof Element) || event.target.closest('button,a,textarea,.md-file-block')) return
      const cell = event.target.closest('th,td') as HTMLTableCellElement | null
      if (cell) this.activate((cell.parentElement as HTMLTableRowElement).rowIndex, cell.cellIndex, 'end')
    })
    this.update(model)
  }

  selection(field: HTMLElement) {
    if (this.active && this.input.field === field) return this.input.selection()
  }

  composition(active: boolean) { this.view.state.facet(tableOptions).composition(active) }

  private outside = (event: Event) => {
    const target = event.target
    if (!(target instanceof Element) || this.grid.contains(target) || target.closest('.md-table-controls,.md-table-menu')) return
    this.close()
  }

  activate(row: number, col: number, edge: 'start' | 'end' = 'start') {
    const cell = this.body.rows[row]?.cells[col]
    if (!cell || this.view.state.readOnly || !this.root.isConnected) return
    const input = this.input
    if (this.active !== cell) {
      this.close()
      this.active = cell
      input.row = row
      input.col = col
      clearCell(cell)
      cell.classList.add('md-table-active')
      cell.append(input.field)
      input.field.setAttribute('aria-label', `Строка ${row + 1}, столбец ${col + 1}`)
      input.field.value = this.model.rows[row]![col]!.value
      input.fit()
      this.renderControls(cell)
      const doc = this.root.ownerDocument
      doc.addEventListener('pointerdown', this.outside, true)
      doc.addEventListener('focusin', this.outside, true)
    }
    const pos = edge === 'start' ? 0 : input.field.value.length
    input.field.focus({ preventScroll: true })
    input.field.setSelectionRange(pos, pos)
    cell.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  private renderControls(cell: HTMLTableCellElement) {
    const options = this.view.state.facet(tableOptions)
    const { row, col } = this.input
    const node = createVNode(NotebookTableControls, {
      cell, row, col, desktop: options.desktop(), rows: this.model.rows.length, cols: this.model.align.length,
      alignment: this.model.align[col] ?? null, onAction: action => this.input.action(action),
    } satisfies InstanceType<typeof NotebookTableControls>['$props'])
    node.appContext = options.context
    render(node, this.controls)
  }

  close() {
    const cell = this.active
    if (!cell) return
    this.active = undefined
    const doc = this.root.ownerDocument
    doc.removeEventListener('pointerdown', this.outside, true)
    doc.removeEventListener('focusin', this.outside, true)
    this.input.finish()
    render(null, this.controls)
    cell.classList.remove('md-table-active')
    const data = this.model.rows[this.input.row]?.[this.input.col]
    if (data) showCell(cell, data, this.view)
    else clearCell(cell)
  }

  update(model: EditorTable) {
    const prev = this.model
    this.model = model
    const { state } = this.view
    const options = state.facet(tableOptions)
    this.root.dataset.tableFrom = String(model.from)
    this.root.classList.toggle('md-table-desktop', options.desktop())
    this.grid.style.setProperty('--md-table-cols', String(model.align.length))
    this.table.tabIndex = state.readOnly ? -1 : 0
    if (state.readOnly || model.rows.length !== prev.rows.length || model.align.length !== prev.align.length) this.close()
    while (this.body.rows.length > model.rows.length) {
      for (const cell of this.body.rows[this.body.rows.length - 1]!.cells) clearCell(cell)
      this.body.deleteRow(-1)
    }
    for (const [row, values] of model.rows.entries()) {
      const tr = this.body.rows[row] ?? this.body.insertRow()
      while (tr.cells.length > values.length) {
        clearCell(tr.cells[tr.cells.length - 1]!)
        tr.deleteCell(-1)
      }
      for (const [col, data] of values.entries()) {
        const cell = tr.cells[col] ?? tr.appendChild(document.createElement(row ? 'td' : 'th'))
        cell.style.textAlign = model.align[col] ?? ''
        if (cell === this.active) this.input.setValue(data.value)
        else if (!this.input.writing || data.value !== prev.rows[row]?.[col]?.value || data.node?.firstChild) {
          showCell(cell, data, this.view)
        }
      }
    }
    if (this.active) this.renderControls(this.active)
  }

  destroy() {
    this.close()
    for (const row of this.body.rows) for (const cell of row.cells) clearCell(cell)
  }
}

const tables = new WeakMap<HTMLElement, TableView>()

export function tableSelection(view: EditorView, opener: HTMLElement) {
  const block = opener.closest<HTMLElement>('.md-table')
  if (block && view.dom.contains(block)) return tables.get(block)?.selection(opener)
}

class TablePreview extends WidgetType {
  readonly doc: Text
  readonly links
  readonly search
  readonly readOnly: boolean
  readonly desktop: boolean

  constructor(readonly model: EditorTable, state: EditorState) {
    super()
    this.doc = state.doc
    this.links = state.field(linkIndex)
    this.search = state.field(searchState, false)
    this.readOnly = state.readOnly
    this.desktop = state.facet(tableOptions).desktop()
  }

  override eq(other: TablePreview) {
    return this.doc === other.doc && this.model.from === other.model.from && this.desktop === other.desktop
      && this.readOnly === other.readOnly && this.links === other.links && this.search === other.search
      && !this.doc.sliceString(this.model.from, this.model.to).includes('![[')
  }

  toDOM(view: EditorView) {
    const block = new TableView(view, this.model)
    tables.set(block.root, block)
    return block.root
  }

  override updateDOM(root: HTMLElement, _view: EditorView, previous: TablePreview) {
    const block = tables.get(root)
    if (!block) return false
    // Не отдаём поле с незаконченным вводом соседней таблице после вставки сверху.
    if (previous.model.from !== this.model.from
      && editorChanges(previous.doc, this.doc.toString(), previous.model.from).mapPos(previous.model.from, 1) !== this.model.from) return false
    block.update(this.model)
    return true
  }

  override destroy(root: HTMLElement) { tables.get(root)?.destroy() }
}

export function tablePreview(state: EditorState, node: SyntaxNode) {
  const model = parseTable(state.doc, node)
  if (model) return new TablePreview(model, state)
}
