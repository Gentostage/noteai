import type { ChangeSpec, Text } from '@codemirror/state'
import type { SyntaxNode } from '@lezer/common'
import { unescapeCell } from '../../shared/entry-links'
import { needsLeadingPipe, trailingEscape } from './editor-table-actions'

export type CellAlignment = 'left' | 'right' | 'center' | null
export type EditorCell = { from: number, to: number, value: string, node?: SyntaxNode }
export type SourceCell = EditorCell & { start: number, end: number, raw: string }
export type TableSourceRow = {
  from: number
  to: number
  raw: string
  prefix: string
  leading: string
  trailing: string
  cells: SourceCell[]
}
export type EditorTable = {
  from: number
  to: number
  rows: EditorCell[][]
  align: CellAlignment[]
  source: { rows: TableSourceRow[], separator: TableSourceRow }
}

const whitespace = /^[ \t]*$/u

function readRow(doc: Text, row: SyntaxNode, bars: number[]): TableSourceRow | undefined {
  const { from, to } = row
  const line = doc.lineAt(from)
  if (line.to !== to) return
  const first = bars[0]
  const last = bars.at(-1)
  const leading = first !== undefined && whitespace.test(doc.sliceString(from, first)) ? doc.sliceString(from, first + 1) : ''
  const trailing = last !== undefined && whitespace.test(doc.sliceString(last + 1, to)) ? doc.sliceString(last, to) : ''
  const separators = bars.slice(leading ? 1 : 0, trailing ? -1 : undefined)
  const end = to - trailing.length
  const cells: SourceCell[] = []
  const nodes = row.getChildren('TableCell')
  let nodeIndex = 0
  let start = from + leading.length
  if (start <= end) separators.push(end)
  for (const end of separators) {
    const raw = doc.sliceString(start, end)
    const value = raw.replace(/^[ \t]+|[ \t]+$/gu, '')
    const from = start + (value ? raw.search(/[^ \t]/u) : Math.ceil(raw.length / 2))
    const node = nodes[nodeIndex]
    const inline = node && node.from >= start && node.to <= end ? node : undefined
    cells.push({ start, end, raw, from, to: from + value.length, value: unescapeCell(value), node: inline })
    start = end + 1
    if (inline) nodeIndex++
  }
  if (nodeIndex !== nodes.length) return
  return { from, to, raw: doc.sliceString(from, to), leading, trailing, prefix: doc.sliceString(line.from, from), cells }
}

function dataRow(doc: Text, row: SyntaxNode) {
  return readRow(doc, row, row.getChildren('TableDelimiter').map(delimiter => delimiter.from))
}

export function parseTable(doc: Text, node: SyntaxNode): EditorTable | undefined {
  if (node.name !== 'Table') return
  const title = node.getChild('TableHeader')
  const divider = node.getChild('TableDelimiter')
  if (!title || !divider) return
  const rowNodes = [title, ...node.getChildren('TableRow')]
  const lines = [title, divider, ...rowNodes.slice(1)]
  const firstLine = doc.lineAt(title.from).number
  if (title.from !== node.from || lines.at(-1)!.to !== node.to
    || lines.some((row, i) => doc.lineAt(row.from).number !== firstLine + i)) return

  const separator = readRow(doc, divider, Array.from(doc.sliceString(divider.from, divider.to).matchAll(/\|/gu),
    match => divider.from + match.index))
  if (!separator?.cells.length || separator.cells.some(cell => !/^:?-+:?$/u.test(cell.value))) return
  const align: CellAlignment[] = separator.cells.map(({ value }) => {
    if (value.startsWith(':')) return value.endsWith(':') ? 'center' : 'left'
    return value.endsWith(':') ? 'right' : null
  })

  // У коротких строк есть виртуальные ячейки. Не разворачиваем неровную
  // таблицу в DOM, многократно превышающий размер исходного текста.
  if (rowNodes.length * align.length > Math.max(10_000, node.to - node.from)) return

  const sourceRows: TableSourceRow[] = []
  const rows: EditorCell[][] = []
  for (const row of rowNodes) {
    const source = dataRow(doc, row)
    if (!source || source.cells.length > align.length || (row === title && source.cells.length !== align.length)) return
    sourceRows.push(source)
    rows.push(Array.from({ length: align.length }, (_, i) => source.cells[i] ?? { from: row.to, to: row.to, value: '' }))
  }
  return { from: node.from, to: node.to, rows, align, source: { rows: sourceRows, separator } }
}

function encodeCell(value: string) {
  return value.replace(/(\\*)\|/gu, (_, escapes: string) => '\\'.repeat(2 * escapes.length + 1) + '|')
}

export function cellOffset(cell: EditorCell, index: number) {
  const part = cell.value.slice(0, index)
  // Внутри экранированной черты каждый введённый слеш занимает две позиции.
  const trailing = /^\\*\|/.test(cell.value.slice(index)) ? /\\+$/.exec(part)?.[0].length ?? 0 : 0
  return cell.from + encodeCell(part).length + trailing
}

export function editCell(table: EditorTable, row: number, col: number, value: string, anchor?: number): ChangeSpec {
  const cell = table.rows[row]?.[col]
  if (!cell) return []
  const normalized = value.replace(/\r\n?|\n/gu, ' ')
  if (cell.value === normalized) return []
  const encoded = encodeCell(normalized)
  const source = table.source.rows[row]!
  const current = source.cells[col]
  if (!current) {
    const start = source.trailing ? ' ' : ' | '
    return { from: source.to, insert: start + ' | '.repeat(col - source.cells.length) + encoded + ' |' }
  }

  const close = source.trailing || col + 1 < source.cells.length
  const pad = close && current.to === current.end && trailingEscape(encoded) ? ' ' : ''
  const leading = col === 0 && !source.leading && needsLeadingPipe(encoded) ? '|' : ''
  const trailing = !close && whitespace.test(encoded) ? '|' : ''
  const before = current.raw.slice(current.from - current.start, current.to - current.start)
  const after = leading + encoded + pad + trailing
  // Позиции ссылок рядом с правкой сохраняются той же картой смещений, что в основном тексте.
  let start = 0
  let end = 0
  // Среди одинаковых фрагментов удаляется именно тот, который выделил пользователь.
  const prefix = anchor === undefined ? before.length : cellOffset(cell, anchor) - cell.from
  while (start < prefix && before[start] === after[start]) start++
  while (end < Math.min(before.length, after.length) - start && before.at(-1 - end) === after.at(-1 - end)) end++
  return { from: current.from + start, to: current.to - end, insert: after.slice(start, after.length - end) }
}
