import { formatCell } from '#shared/format'
import type { CellValue, QueryColumn } from '#shared/model'
import type { WidgetBlock, WidgetCommand, WidgetView } from '#shared/widgets'

export type ManualWidgetCommand = Extract<WidgetCommand, { op: 'pin' | 'resize' | 'move' | 'remove' }>

type WidgetCell = { value: CellValue | undefined, column: QueryColumn }

export function widgetCell(widget: WidgetView, slot: string): WidgetCell | undefined {
  const binding = widget.bindings[slot]
  const result = widget.data[slot]
  const column = binding?.kind === 'query' && binding.key
    ? result?.columns.find(column => column.key === binding.key)
    : result?.columns[0]
  if (column) return { value: result?.rows[0]?.[column.key], column }
}

export function widgetValueParts(cell: WidgetCell | undefined, timeZone: string) {
  if (!cell) return ['—']
  const values = Array.isArray(cell.value) && cell.value.length ? cell.value : [cell.value]
  return values.map(value => formatCell(value, cell.column, timeZone))
}

export function widgetBlockText(block: WidgetBlock, widget: WidgetView, timeZone: string) {
  if (block.kind !== 'title' && block.kind !== 'caption') return ''
  const { slot } = block
  const detail = slot ? widget.errors[slot] || widgetValueParts(widgetCell(widget, slot), timeZone).join(' · ') : undefined
  return [block.text, detail].filter(Boolean).join(' ') || (block.kind === 'title' ? widget.title : '')
}

function blockSlots(block: WidgetBlock): string[] {
  if ('children' in block) return block.children.flatMap(blockSlots)
  return 'slot' in block && block.slot ? [block.slot] : []
}

function mainSlot(block: WidgetBlock): string | undefined {
  if (block.kind === 'value') return block.slot
  if ('children' in block) return block.children.map(mainSlot).find(Boolean)
}

export function primaryWidgetSlot(widget: WidgetView) {
  return mainSlot(widget.root) ?? blockSlots(widget.root)[0]
}
