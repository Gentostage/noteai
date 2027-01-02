import { forceParsing, syntaxTree, syntaxTreeAvailable } from '@codemirror/language'
import type { EditorState, Text } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import type { Tree } from '@lezer/common'
import { collectEntryHeadings, type EntryHeading } from '../../shared/entry-headings'
import type { EntryLink } from '../../shared/planner'

export type NoteHeading = { from: number, level: number, label: string }

const emptyLinks: ReadonlyMap<number, EntryLink> = new Map()
const cached = new WeakMap<Text, { tree: Tree, links: ReadonlyMap<number, EntryLink>, headings: EntryHeading[] }>()

export function editorEntryHeadings(state: EditorState, links = emptyLinks): EntryHeading[] {
  const { doc } = state
  const tree = syntaxTree(state)
  const previous = cached.get(doc)
  if (previous?.tree === tree && previous.links === links) return previous.headings

  const headings = collectEntryHeadings(tree, (from, to) => doc.sliceString(from, to), at => links.get(at)?.title ?? undefined)
  cached.set(doc, { tree, links, headings })
  return headings
}

export function noteHeadings(state: EditorState, links: ReadonlyMap<number, EntryLink>): NoteHeading[] {
  return editorEntryHeadings(state, links).map(({ from, level, label }) => ({ from, level, label }))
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
