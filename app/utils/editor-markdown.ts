import { Language, defineLanguageFacet, languageDataProp, syntaxTree } from '@codemirror/language'
import { StateEffect, StateField, type EditorState, type Range, type Text } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'
import { entryMarkdown } from '#shared/entry-links'
import type { EntryLink } from '#shared/planner'
import { searchOverlaps, searchState } from './editor-find'
import { linkAt, linkIndex } from './editor-links'
import { linkHref } from './noteMarkdown'

const data = defineLanguageFacet()
const language = new Language(data, entryMarkdown.configure({
  props: [languageDataProp.add({ Document: data })],
}), [], 'Markdown')

class TaskBox extends WidgetType {
  constructor(readonly at: number, readonly checked: boolean, readonly label: string) { super() }
  override eq(other: TaskBox) { return this.at === other.at && this.checked === other.checked && this.label === other.label }
  toDOM(view: EditorView) {
    const control = document.createElement('label')
    control.className = 'md-task'
    const box = control.appendChild(document.createElement('input'))
    box.type = 'checkbox'
    box.checked = this.checked
    box.setAttribute('aria-label', this.label || 'Выполнено')
    box.addEventListener('change', () => {
      view.dispatch({ changes: { from: this.at + 1, to: this.at + 2, insert: box.checked ? 'x' : ' ' }, userEvent: 'input.task' })
    })
    return control
  }
}

class TablePreview extends WidgetType {
  constructor(readonly node: SyntaxNode, readonly doc: Text, readonly links: ReadonlyMap<number, EntryLink>) { super() }
  override eq(other: TablePreview) {
    return this.node.from === other.node.from && this.links === other.links
      && this.doc.sliceString(this.node.from, this.node.to) === other.doc.sliceString(other.node.from, other.node.to)
  }
  toDOM(view: EditorView) {
    const container = document.createElement('div')
    container.className = 'md-table'
    const table = container.appendChild(document.createElement('table'))
    for (let row = this.node.firstChild; row; row = row.nextSibling) {
      if (row.name !== 'TableHeader' && row.name !== 'TableRow') continue
      const tr = table.insertRow()
      // Lezer опускает пустую ячейку между двумя разделителями.
      for (let cell = row.firstChild; cell; cell = cell.nextSibling) {
        const empty = cell.name === 'TableDelimiter'
        if (empty && cell.prevSibling?.name !== 'TableDelimiter') continue
        const td = tr.appendChild(document.createElement(row.name === 'TableHeader' ? 'th' : 'td'))
        const anchor = cell.from
        let pos = anchor
        for (const token of cell.getChildren('EntryLink')) {
          td.append(this.doc.sliceString(pos, token.from), linkAt(view.state, token.from, token.to).toDOM(view))
          pos = token.to
        }
        if (!empty) td.append(this.doc.sliceString(pos, cell.to))
        td.addEventListener('click', (event) => {
          if (view.state.readOnly || event.target !== td) return
          view.dispatch({ selection: { anchor } })
          view.focus()
        })
      }
    }
    return container
  }
}

// Документ всегда содержит исходный Markdown. На активной строке открываем
// маркеры для правки, на остальных их заменяют декорации CodeMirror.
function format(state: EditorState, focused: boolean) {
  const ranges: Range<Decoration>[] = []
  const { doc } = state
  const active = focused ? doc.lineAt(state.selection.main.head) : undefined
  function mark(from: number, to: number, tagName: string, attrs?: Record<string, string>) {
    if (to > from) ranges.push(Decoration.mark({ tagName, attributes: attrs }).range(from, to))
  }
  const hide = (from: number, to: number) => ranges.push(Decoration.replace({}).range(from, to))
  const line = (at: number, style: string) => ranges.push(Decoration.line({ class: style }).range(doc.lineAt(at).from))
  syntaxTree(state).iterate({
    enter(part) {
      const { name, from, to } = part
      const editing = (active && active.from <= to && active.to >= from) || searchOverlaps(state, from, to)
      if (name.startsWith('ATXHeading') || name.startsWith('SetextHeading')) {
        const level = name.at(-1)!
        ranges.push(Decoration.line({ attributes: { class: 'md-heading md-h' + level, role: 'heading', 'aria-level': level } }).range(doc.lineAt(from).from))
      }
      switch (name) {
        case 'Table':
          if (!editing && !doc.sliceString(from, to).includes('![[')) {
            ranges.push(Decoration.replace({ block: true, widget: new TablePreview(part.node, doc, state.field(linkIndex)) }).range(from, to))
          }
          else {
            for (let i = doc.lineAt(from).number; i <= doc.lineAt(to).number; i++) line(doc.line(i).from, 'md-raw')
          }
          return false
        case 'FencedCode': case 'CodeBlock': {
          const last = doc.lineAt(to).number
          for (let i = doc.lineAt(from).number; i <= last; i++) line(doc.line(i).from, 'md-raw')
          return false
        }
        case 'QuoteMark':
          line(from, 'md-quote')
          if (!editing) hide(from, doc.sliceString(to, to + 1) === ' ' ? to + 1 : to)
          break
        case 'ListMark':
          if (part.node.parent?.getChild('Task') && !editing) hide(from, part.node.parent.getChild('Task')!.from)
          else if (part.node.parent?.parent?.name === 'BulletList' && !editing) mark(from, to, 'span', { class: 'md-bullet' })
          break
        case 'TaskMarker': {
          const checked = doc.sliceString(from + 1, from + 2) !== ' '
          const end = doc.lineAt(to).to
          if (!editing) {
            ranges.push(Decoration.replace({ widget: new TaskBox(from, checked, doc.sliceString(to, end).trim()) }).range(from, to))
            if (checked) mark(to, end, 's')
          }
          break
        }
        case 'StrongEmphasis': mark(from, to, 'strong'); break
        case 'Emphasis': mark(from, to, 'em'); break
        case 'Strikethrough': mark(from, to, 's'); break
        case 'InlineCode': mark(from, to, 'code'); break
        case 'HeaderMark': case 'EmphasisMark': case 'StrikethroughMark': case 'CodeMark':
          if (!editing) hide(from, name === 'HeaderMark' && doc.sliceString(to, to + 1) === ' ' ? to + 1 : to)
          break
        case 'Image': return false
        case 'EntryLink':
          if (!searchOverlaps(state, from, to) && (!editing || state.selection.main.head <= from || state.selection.main.head >= to)) {
            ranges.push(Decoration.replace({ widget: linkAt(state, from, to) }).range(from, to))
          }
          break
        case 'Link': {
          const url = part.node.getChild('URL')
          if (!url || editing) break
          const href = linkHref(doc.sliceString(url.from, url.to))
          const end = part.node.getChildren('LinkMark')[1]?.from
          if (href && end && end > from + 1) {
            hide(from, from + 1)
            mark(from + 1, end, 'a', { href, target: '_blank', rel: 'noopener noreferrer' })
            hide(end, to)
            return false
          }
          break
        }
      }
    },
  })
  return Decoration.set(ranges, true)
}

const focusChanged = StateEffect.define<boolean>()
const focused = StateField.define<boolean>({
  create: () => false,
  update: (hasFocus, tr) => tr.effects.find(e => e.is(focusChanged))?.value ?? hasFocus,
})
const preview = StateField.define<DecorationSet>({
  create: state => format(state, false),
  update(value, tr) {
    const prev = tr.startState
    const next = tr.state
    const editing = next.field(focused) && !next.readOnly
    const wasEditing = prev.field(focused) && !prev.readOnly
    if (!tr.docChanged && editing === wasEditing && syntaxTree(prev) === syntaxTree(next)
      && prev.field(searchState, false)?.query === next.field(searchState, false)?.query
      && prev.field(linkIndex) === next.field(linkIndex) && (!editing || !tr.selection)) return value
    return format(next, editing)
  },
  provide: field => EditorView.decorations.from(field),
})
export const markdownDisplay = [language, focused, EditorView.focusChangeEffect.of((_, focus) => focusChanged.of(focus)), preview]
