import { Facet, type EditorState, type Range } from '@codemirror/state'
import { Decoration, WidgetType, type EditorView } from '@codemirror/view'
import { createVNode, render, type AppContext } from 'vue'
import NotebookCallout from '~/components/NotebookCallout.vue'
import { searchOverlaps } from './editor-find'

export const calloutContext = Facet.define<AppContext, AppContext>({ combine: contexts => contexts[0]! })

class Callout extends WidgetType {
  constructor(readonly at: number, readonly name: string, readonly readOnly: boolean) { super() }
  override eq(other: Callout) {
    return other.at === this.at && other.name === this.name && other.readOnly === this.readOnly
  }

  toDOM(view: EditorView) {
    const span = document.createElement('span')
    const icon = createVNode(NotebookCallout, {
      kind: this.name.toLowerCase(), readOnly: this.readOnly,
      onChange: (kind: string) => {
        if (view.state.readOnly || !span.isConnected || this.name === kind) return
        const to = this.at + this.name.length
        if (view.state.doc.sliceString(this.at, to) !== this.name) return
        view.dispatch({ changes: { from: this.at, to, insert: kind }, userEvent: 'input.callout' })
      },
    })
    icon.appContext = view.state.facet(calloutContext)
    render(icon, span)
    return span
  }

  override destroy(node: HTMLElement) { render(null, node) }
}

// У выноски может быть несколько абзацев, а в одной цитате — несколько выносок.
// Заголовок остаётся обычным текстом, пока курсор или поиск внутри маркера.
export function calloutLines(state: EditorState, from: number, to: number, ranges: Range<Decoration>[], focused: boolean) {
  const { doc } = state
  const last = doc.lineAt(to).number
  let kind: string | undefined
  let previous: number | undefined
  const end = () => {
    if (previous !== undefined) ranges.push(Decoration.line({ class: 'md-callout-last' }).range(previous))
  }
  for (let i = doc.lineAt(from).number; i <= last; i++) {
    const row = doc.line(i)
    const start = Math.max(row.from, from)
    const marker = /^>[ \t]*\[!([^\s[\]]{1,100})\](?=$|[ \t])[ \t]?/.exec(doc.sliceString(start, row.to))
    if (marker) {
      end()
      const name = marker[1]!
      kind = name.toLowerCase()
      const pos = start + marker[0].indexOf('[!') + 2
      const until = start + marker[0].length
      const cursor = state.selection.main.head
      if (!(focused && cursor >= start && cursor < until) && !searchOverlaps(state, start, until)) {
        ranges.push(Decoration.replace({ widget: new Callout(pos, name, state.readOnly) }).range(start, until))
      }
    }
    else if (!kind) return false
    else {
      const match = /^\s*>[ \t]?/.exec(row.text)
      if (match && !searchOverlaps(state, start, start + match[0].length)) {
        ranges.push(Decoration.replace({}).range(start, start + match[0].length))
      }
    }
    const variant = kind && ['tip', 'warning', 'important'].includes(kind) ? ' md-callout-' + kind : ''
    ranges.push(Decoration.line({ class: 'md-callout' + variant + (marker ? ' md-callout-first' : '') }).range(row.from))
    previous = row.from
  }
  end()
  return true
}
