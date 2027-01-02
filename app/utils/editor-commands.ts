import { pickedCompletion, startCompletion, type Completion } from '@codemirror/autocomplete'
import { isolateHistory } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import { EditorSelection, type ChangeSpec, type EditorState, type TransactionSpec } from '@codemirror/state'
import type { EditorView, KeyBinding } from '@codemirror/view'

const delimiters = { bold: '**', italic: '*', strike: '~~', highlight: '==', inlineCode: '`' }
export type InlineFormat = keyof typeof delimiters
const formatNodes: Record<InlineFormat, [string, string]> = {
  bold: ['StrongEmphasis', 'EmphasisMark'], italic: ['Emphasis', 'EmphasisMark'],
  strike: ['Strikethrough', 'StrikethroughMark'], highlight: ['Highlight', 'HighlightMark'], inlineCode: ['InlineCode', 'CodeMark'],
}

const prefixes = { heading: '## ', list: '- ', task: '- [ ] ', quote: '> ' }
type LineFormat = keyof typeof prefixes
const blocks = {
  ...prefixes,
  table: '| Столбец 1 | Столбец 2 |\n| --- | --- |\n|  |  |\n|  |  |',
  callout: '> [!note] ',
  code: '```\n\n```',
  rule: '---\n\n',
  link: '[[]]',
}
export type EditorInsert = keyof typeof blocks

const nestedFormats = new Set(['Emphasis', 'StrongEmphasis', 'Strikethrough', 'Highlight'])
const inlineNames = new Set([...nestedFormats, 'InlineCode', 'Link', 'Autolink', 'EntryLink', 'EntryFile', 'Image'])
const codeNames = new Set(['FencedCode', 'CodeBlock', 'InlineCode'])
const linePrefix = /^[ \t]*(?:>[ \t]*)*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?(?:#{1,6}[ \t]+)?/

function isInCode(state: EditorState, pos: number) {
  for (let node = syntaxTree(state).resolveInner(pos, 1);; node = node.parent) {
    if (codeNames.has(node.name) && (node.name !== 'InlineCode' || (pos > node.from && pos < node.to))) return true
    if (!node.parent) return false
  }
}

function selectedLines(state: EditorState) {
  const { from, to } = state.selection.main
  const first = state.doc.lineAt(from).number
  const last = state.doc.lineAt(to > from ? to - 1 : to).number
  return Array.from({ length: last - first + 1 }, (_, index) => state.doc.line(first + index))
}

function transaction(state: EditorState, edits: ChangeSpec, cursor?: number): TransactionSpec {
  const changes = state.changes(edits)
  const { from, to, anchor } = state.selection.main
  // При следующем нажатии всё оформление должно попасть внутрь выделения, включая конец последней строки.
  const start = changes.mapPos(from, from === to ? 1 : -1)
  const end = changes.mapPos(to, 1)
  return {
    changes, selection: cursor !== undefined ? EditorSelection.cursor(cursor)
      : anchor === from ? EditorSelection.range(start, end) : EditorSelection.range(end, start),
    annotations: isolateHistory.of('full'), scrollIntoView: true, userEvent: 'input',
  }
}

function cutsInline(state: EditorState, from: number, to: number) {
  let blocked = false
  syntaxTree(state).iterate({
    from, to,
    enter(node) {
      const insideStyle = nestedFormats.has(node.name) && node.from < from && node.to > to
      if (!insideStyle && inlineNames.has(node.name) && node.from < to && node.to > from && (node.from < from || node.to > to)) blocked = true
      return !blocked
    },
  })
  return blocked
}

type Formatted = { from: number, to: number, open: number, close: number }

function existingFormats(state: EditorState, kind: InlineFormat, from: number, to: number) {
  const [name, mark] = formatNodes[kind]
  const spans: Formatted[] = []
  syntaxTree(state).iterate({
    from, to,
    enter(part) {
      if (part.name !== name || part.from >= to || part.to <= from) return
      const [left, right] = part.node.getChildren(mark)
      if (!left || !right) return
      const text = kind === 'inlineCode' ? state.doc.sliceString(left.to, right.from) : ''
      const padded = /^ .+ $/.test(text) && (/^ `/.test(text) || /` $/.test(text))
      spans.push({ from: left.from, to: right.to, open: left.to + Number(padded), close: right.from - Number(padded) })
      return false
    },
  })
  return spans
}

export function formatSelection(state: EditorState, kind: InlineFormat): TransactionSpec | undefined {
  if (state.readOnly) return
  const { from, to, empty } = state.selection.main
  const marker = delimiters[kind]
  if (empty) {
    if (isInCode(state, from)) return
    return transaction(state, { from, insert: marker + marker }, from + marker.length)
  }
  const formatted = existingFormats(state, kind, from, to)
  const plain: ChangeSpec[] = []
  const wrap = (start: number, end: number) => {
    if (end <= start) return
    const text = state.doc.sliceString(start, end)
    if (!text.trim()) return
    const left = start + text.length - text.trimStart().length
    const right = end - text.length + text.trimEnd().length
    if (isInCode(state, left) || cutsInline(state, left, right)) return
    let delimiter = marker
    let pad = ''
    if (kind === 'inlineCode') {
      const content = text.trim()
      delimiter = '`'.repeat(1 + Math.max(0, ...Array.from(content.matchAll(/`+/g), run => run[0].length)))
      if (/^`|`$/.test(content)) pad = ' '
    }
    plain.push({ from: left, insert: delimiter + pad }, { from: right, insert: pad + delimiter })
  }
  let first = 0
  for (const line of selectedLines(state)) {
    const end = Math.min(to, line.to)
    let start = Math.max(from, line.from + linePrefix.exec(line.text)![0].length)
    while (first < formatted.length && formatted[first]!.to <= start) first++
    for (let index = first; index < formatted.length; index++) {
      const span = formatted[index]!
      if (span.from >= end) break
      wrap(start, span.from)
      start = span.to
    }
    wrap(start, end)
  }
  if (plain.length) return transaction(state, plain)
  if (formatted.length) return transaction(state, formatted.flatMap(span => [
    { from: span.from, to: span.open }, { from: span.close, to: span.to },
  ]))
}

function lineFormat(state: EditorState, kind: LineFormat) {
  const prefix = prefixes[kind]
  const rows = selectedLines(state).filter(line => !isInCode(state, line.from))
  if (!rows.length) return
  const edits = rows.map((line) => {
    const indent = /^[ \t]*/.exec(line.text)![0].length
    const from = line.from + indent
    const remove = line.text.startsWith(prefix, indent)
    return { from, to: from + (remove ? prefix.length : 0), insert: remove ? '' : prefix }
  })
  return transaction(state, edits)
}

export function insertMarkdown(state: EditorState, kind: EditorInsert, from: number, to: number) {
  if (state.readOnly) return
  const text = blocks[kind]
  if (kind === 'link') return transaction(state, { from, to, insert: text }, from + 2)
  const line = state.doc.lineAt(from)
  const before = state.doc.sliceString(line.from, from)
  const after = state.doc.sliceString(to, state.doc.lineAt(to).to)
  const separate = (kind === 'rule' || kind === 'table') && line.number > 1 && state.doc.line(line.number - 1).text.trim()
  const lead = before.trim() ? '\n\n' : separate ? '\n' : ''
  const next = state.doc.lineAt(to).number + 1
  const gap = kind === 'table' && next <= state.doc.lines && state.doc.line(next).text.trim()
  const end = (kind === 'table' || kind === 'code') && after.trim() ? '\n\n' : gap ? '\n' : ''
  const offset = kind === 'table' ? 2 : kind === 'code' ? 4 : text.length
  return transaction(state, { from, to, insert: lead + text + end }, from + lead.length + offset)
}

export function applyInsert(view: EditorView, kind: EditorInsert, from?: number, to?: number, completion?: Completion) {
  const { state } = view
  if (state.readOnly) return
  let edit: TransactionSpec | undefined
  if (from !== undefined && to !== undefined) edit = insertMarkdown(state, kind, from, to)
  else if (kind in prefixes) edit = lineFormat(state, kind as LineFormat)
  else {
    const range = state.selection.main
    const chosen = state.doc.sliceString(range.from, range.to)
    if (kind === 'link' && chosen && !/[\n[\]|]/.test(chosen) && chosen.length <= 300) {
      edit = transaction(state, [
        { from: range.from, insert: '[[' }, { from: range.to, insert: ']]' },
      ], range.to + 2)
    }
    else edit = insertMarkdown(state, kind, range.to, range.to)
  }
  if (!edit) return
  if (completion) view.dispatch(edit, { annotations: pickedCompletion.of(completion) })
  else view.dispatch(edit)
  view.focus()
  if (kind === 'link') startCompletion(view)
  if (kind === 'table') {
    const start = view.state.selection.main.head - 2
    const table = view.contentDOM.querySelector(`[data-table-from="${start}"]`)
    table?.querySelector('th')?.click()
    table?.querySelector('textarea')?.select()
  }
}

export function applyInlineFormat(view: EditorView, kind: InlineFormat) {
  const edit = formatSelection(view.state, kind)
  if (!edit) return false
  view.dispatch(edit)
  view.focus()
  return true
}

export function continueList(view: EditorView) {
  if (view.state.readOnly) return false
  const { doc, selection } = view.state
  const { from, empty } = selection.main
  const row = doc.lineAt(from)
  if (!empty || from !== row.to || isInCode(view.state, from)) return false
  const marker = /^(\s*)([-*+] (?:\[[xX ]\] )?|(\d{1,9})[.)] )/.exec(row.text)
  if (!marker) return false
  const next = marker[3] ? marker[0].replace(marker[3], String(Number(marker[3]) + 1)) : marker[0].replace(/\[[xX]\]/, '[ ]')
  if (row.text === marker[0]) view.dispatch({ changes: { from: row.from, to: row.to }, userEvent: 'delete' })
  else view.dispatch({ ...view.state.replaceSelection('\n' + next), userEvent: 'input', scrollIntoView: true })
  return true
}

export const editorCommandKeymap: KeyBinding[] = [
  { key: 'Mod-b', run: view => applyInlineFormat(view, 'bold'), preventDefault: true },
  { key: 'Mod-i', run: view => applyInlineFormat(view, 'italic'), preventDefault: true },
  { key: 'Enter', run: continueList },
]
