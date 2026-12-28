import { formatCell } from '#shared/format'
import { widgetCell, type WidgetBlock, type WidgetCell, type WidgetCommand, type WidgetView } from '#shared/widgets'

export type ManualWidgetCommand = Extract<WidgetCommand, { op: 'pin' | 'resize' | 'move' | 'remove' }>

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
