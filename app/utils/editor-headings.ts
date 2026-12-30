import { forceParsing, syntaxTree, syntaxTreeAvailable } from '@codemirror/language'
import type { EditorState, Text } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'
import { entryToken } from '../../shared/entry-links'
import type { EntryLink } from '../../shared/planner'

export type NoteHeading = { from: number, level: number, label: string }

const hidden = new Set(['HeaderMark', 'QuoteMark', 'EmphasisMark', 'StrikethroughMark', 'CodeMark', 'HTMLTag'])

function headingText(doc: Text, heading: SyntaxNode, links: ReadonlyMap<number, EntryLink>) {
  let title = ''
  let pos = heading.from
  heading.cursor().iterate(({ name, node, from, to }) => {
    if (from < pos) return false
    let replacement = ''
    if (name === 'EntryLink') {
      const token = entryToken(doc.sliceString(from, to), from)
      replacement = token.alias || links.get(from)?.title || token.title
    }
    else if (name === 'EntryFile') replacement = doc.sliceString(from + 3, to - 2)
    else if (name === 'Escape') replacement = doc.sliceString(from + 1, to)
    else if (name === 'LinkMark') {
      // После подписи ссылки отбрасываем весь адрес, включая заголовок в кавычках.
      if (doc.sliceString(from, to) === ']' && node.parent) to = node.parent.to
    }
    else if (!hidden.has(name)) return
    title += doc.sliceString(pos, from) + replacement
    pos = to
    return false
  })
  return (title + doc.sliceString(pos, heading.to)).replace(/\s+/g, ' ').trim() || 'Без названия'
}

export function noteHeadings(state: EditorState, links: ReadonlyMap<number, EntryLink>) {
  const items: NoteHeading[] = []
  syntaxTree(state).iterate({
    enter({ name, from, node }) {
      if (name.startsWith('ATXHeading') || name.startsWith('SetextHeading')) {
        items.push({ from, level: Number(name.at(-1)), label: headingText(state.doc, node, links) })
        return false
      }
      if (name === 'FencedCode' || name === 'CodeBlock' || name === 'Table' || name === 'Paragraph') return false
    },
  })
  return items
}

// Фоновый разбор CodeMirror может остановиться за видимой частью заметки.
// Достраиваем именно его дерево, понемногу между кадрами.
export function readHeadings(view: EditorView, ready: (state: EditorState) => void) {
  let frame = requestAnimationFrame(read)
  function read() {
    if (syntaxTreeAvailable(view.state) || forceParsing(view, view.state.doc.length, 12)) ready(view.state)
    else frame = requestAnimationFrame(read)
  }
  return () => cancelAnimationFrame(frame)
}
