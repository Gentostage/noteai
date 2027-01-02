import { formatCell } from '../../shared/format'
import type { Query, TableFilter } from '../../shared/query'
import type { WidgetRows } from './widget-rows'
import { widgetCell, type WidgetBlock, type WidgetCell, type WidgetCommand, type WidgetSource, type WidgetView } from '../../shared/widgets'

export type WidgetSelection = {
  widget: WidgetView
  opener: HTMLElement
  chart?: { label: string, toggle: () => void }
}

export type ManualWidgetCommand = Extract<WidgetCommand, { op: 'pin' | 'resize' | 'move' | 'remove' | 'configure' | 'edit' }>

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
  const slot = mainSlot(widget.root) ?? blockSlots(widget.root)[0]
  return slot && (widget.sources[slot] || widget.calculations?.[slot])
    ? slot
    : Object.keys(widget.sources)[0] ?? Object.keys(widget.calculations ?? {})[0]
}

export type TableSource = {
  title: string
  query?: WidgetSource
  tableFilter?: Pick<TableFilter, 'conditions' | 'metric'>
  orderBy?: Query['orderBy']
  extraSelect?: Query['select']
}

export function tableSource(widget: WidgetView, { tableFilter, ...source }: WidgetRows, slot = primaryWidgetSlot(widget), input?: string): TableSource | undefined {
  const filtered = tableFilter?.metric || source.filters.length || source.sinceLast || source.recordIds || source.excludeMarked
    || source.excludeMarkers || source.timeline || source.movements !== undefined
  const result: TableSource = { title: widget.title, query: filtered ? source : undefined }
  if (tableFilter) return { ...result, tableFilter }
  const binding = slot ? widget.bindings[slot] : undefined
  const sourceBinding = binding?.kind === 'formula' && input ? binding.inputs[input] : binding
  const query = sourceBinding?.kind === 'query' ? sourceBinding.query : undefined
  // Порядок групп и агрегатов не задаёт порядок отдельных записей.
  if (query && query.orderBy.length && !query.aggregates.length && !query.groupBy.length) {
    const extraSelect: Query['select'] = []
    const orderBy = query.orderBy.map(({ key, direction }, index) => {
      const field = query.select.find(item => item.key === key)?.field
      if (!field) return { key, direction } // createdAt или updatedAt
      if (!field.via) return { key: field.fieldId, direction }
      // Связанный столбец нужен для сортировки, но его нет среди столбцов самой таблицы.
      const alias = 'via' + index
      extraSelect.push({ key: alias, field })
      return { key: alias, direction }
    })
    return { ...result, orderBy, extraSelect }
  }
  if (filtered) return result
}
