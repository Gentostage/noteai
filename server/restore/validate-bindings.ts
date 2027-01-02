import { widgetDefinitionSchema } from '../../shared/widgets'
import type { Tx } from '../db'
import type { Widget } from '../db/schema'
import type { CatalogLookup } from '../engine/catalog'
import type { QueryCalendar } from '../engine/query/events'
import type { ChatAccess } from '../engine/scope'
import { validateWidgetColumns } from '../engine/widget-columns'
import { parseStored } from './validation'

export { bindingColumns } from '../engine/widget-columns'

export async function validateWidget(tx: Tx, row: Widget, catalog: CatalogLookup, calendar: QueryCalendar, access: ChatAccess) {
  const definition = parseStored(widgetDefinitionSchema, { root: row.root, style: row.style, bindings: row.bindings })
  await validateWidgetColumns(tx, { ...row, ...definition }, catalog, calendar, access)
}
