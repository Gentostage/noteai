import type { ChangeSpec } from '@codemirror/state'
import type { EditorTable, SourceCell, TableSourceRow } from './editor-table'

export type TableAction = 'above' | 'below' | 'left' | 'right' | 'up' | 'down' | 'moveLeft' | 'moveRight'
  | 'alignLeft' | 'alignRight' | 'deleteRow' | 'deleteColumn' | 'deleteTable'

type TextMove = { from: number, to: number, target: number }
type Result = { changes: ChangeSpec, row: number, col: number, moves?: TextMove[] }
type CellPart = Pick<SourceCell, 'raw'> & Partial<Pick<SourceCell, 'start' | 'end'>>

const empty: CellPart = { raw: '  ' }
const whitespace = /^[ \t]*$/u

export function trailingEscape(text: string) {
  return (text.match(/\\+$/u)?.[0].length ?? 0) % 2 !== 0
}

export function needsLeadingPipe(text: string) {
  // Первая ячейка без внешней черты не должна стать разметкой всего блока.
  return whitespace.test(text) || /^[ \t]{4}|^[ \t]*(?:\t|>|#{1,6}(?:[ \t]|$)|(?:[-+*]|\d{1,9}[.)])[ \t]|`{3,}|~{3,}|<(?:\/?[a-z]|[!?]))/iu.test(text)
}

function renderRow(row: TableSourceRow, cells: CellPart[], target: number, moves: TextMove[]) {
  if (!cells.length) cells = [empty]
  const leading = row.leading || (needsLeadingPipe(cells[0]!.raw) ? '|' : '')
  const noPipe = cells.length === 1 && !leading
  const trailing = row.trailing || (noPipe || whitespace.test(cells.at(-1)!.raw) ? '|' : '')
  let text = leading
  for (const [i, cell] of cells.entries()) {
    if (i) text += '|'
    if (cell.start !== undefined && cell.end !== undefined && cell.end > cell.start) {
      moves.push({ from: cell.start, to: cell.end, target: target + text.length })
    }
    text += cell.raw
    if ((i + 1 < cells.length || trailing) && trailingEscape(cell.raw)) text += ' '
  }
  return text + trailing
}

function changeColumns(table: EditorTable, index: number, action: 'insert' | 'delete' | 'move', other = index) {
  const changes: ChangeSpec[] = []
  const moves: TextMove[] = []
  const { rows, separator } = table.source
  let offset = 0
  for (const row of [rows[0]!, separator, ...rows.slice(1)]) {
    const cells: CellPart[] = row.cells.slice()
    if (action === 'insert') {
      if (index > cells.length) continue
      cells.splice(index, 0, row === separator ? { raw: ' --- ' } : empty)
    }
    else if (action === 'delete') {
      if (index >= cells.length) continue
      cells.splice(index, 1)
    }
    else {
      if (Math.min(index, other) >= cells.length) continue
      while (cells.length <= Math.max(index, other)) cells.push(empty)
      const current = cells[index]!
      cells[index] = cells[other]!
      cells[other] = current
    }

    const insert = renderRow(row, cells, row.from + offset, moves)
    changes.push({ from: row.from, to: row.to, insert })
    offset += insert.length - row.raw.length
  }
  return { changes, moves }
}

function swapRows(table: EditorTable, row: number, other: number, col: number): Result | undefined {
  if (row === 0 || other <= 0 || other >= table.rows.length) return
  const first = table.source.rows[Math.min(row, other)]!
  const second = table.source.rows[Math.max(row, other)]!
  return {
    row: other,
    col,
    changes: [
      { from: first.from, to: first.to, insert: second.raw },
      { from: second.from, to: second.to, insert: first.raw },
    ],
    moves: [
      { from: second.from, to: second.to, target: first.from },
      { from: first.from, to: first.to, target: second.from + second.raw.length - first.raw.length },
    ],
  }
}

export function tableAction(table: EditorTable, row: number, col: number, action: TableAction): Result | undefined {
  const source = table.source.rows[row]
  if (!source || !table.rows[row]?.[col]) return
  const width = table.align.length
  const emptyRow = '|' + '  |'.repeat(width)
  switch (action) {
    case 'above':
      if (row === 0) return
      return { changes: { from: source.from, insert: emptyRow + '\n' + source.prefix }, row, col }
    case 'below': {
      const previous = row === 0 ? table.source.separator : source
      return { changes: { from: previous.to, insert: '\n' + previous.prefix + emptyRow }, row: row + 1, col }
    }
    case 'up': return swapRows(table, row, row - 1, col)
    case 'down': return swapRows(table, row, row + 1, col)
    case 'left':
    case 'right': {
      const nextCol = col + (action === 'right' ? 1 : 0)
      return { ...changeColumns(table, nextCol, 'insert'), row, col: nextCol }
    }
    case 'moveLeft':
    case 'moveRight': {
      const nextCol = col + (action === 'moveRight' ? 1 : -1)
      if (nextCol < 0 || nextCol >= width) return
      return { ...changeColumns(table, col, 'move', nextCol), row, col: nextCol }
    }
    case 'alignLeft':
    case 'alignRight': {
      const cell = table.source.separator.cells[col]!
      const rule = cell.value.replaceAll(':', '')
      const insert = action === 'alignLeft' ? ':' + rule : rule + ':'
      if (insert === cell.value) return
      return { changes: { from: cell.from, to: cell.to, insert }, row, col }
    }
    case 'deleteRow':
      if (row === 0) return
      return { changes: { from: source.from - source.prefix.length - 1, to: source.to }, row: Math.min(row, table.rows.length - 2), col }
    case 'deleteColumn':
      if (width <= 1) return
      return { ...changeColumns(table, col, 'delete'), row, col: Math.min(col, width - 2) }
    case 'deleteTable': return { changes: { from: table.from, to: table.to }, row: 0, col: 0 }
  }
}
