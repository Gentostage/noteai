import type { Aggregate, FieldType, FieldValue, Money } from './fields'
import type { FileInfo } from './files'
import type { ComputedField, InsideField } from './commands'
import type { Query, TableCondition } from './query'
import type { TableColumn } from './table-columns'
import type { BoardColor } from './boards'
import type { PartPreview } from './record-parts'
import type { chartTypes } from './charts'
import type { EventSpec, TimeBoundary } from './events'
import type { EntryArea } from './planner'

type Entity = { id: string, version: number, position: number, archived: boolean }
type NamedEntity = Entity & { name: string }
export type SectionMeta = NamedEntity & { hiddenOnHome?: boolean, builtin?: EntryArea | null }
export type SidebarGroup = { id: 'tables' | 'boards' | 'notes', name: string, version: number }
export type CollectionMeta = NamedEntity & {
  sectionId: string
  titleFieldId: string | null
  excludeFromTotalsFieldId?: string | null
  event?: EventSpec | null
  columns?: TableColumn[] | null
}
export type TableFilterMeta = NamedEntity & { collectionId: string, filter: TableCondition[], groupBy: string | null }
export type FieldMeta = NamedEntity & {
  collectionId: string
  type: FieldType
  unit: string | null
  aggregates: Aggregate[]
  targetCollectionId: string | null
  computed?: ComputedField | null
  required?: boolean
  inside?: InsideField | null
}
type OptionMeta = NamedEntity & { fieldId: string, color?: BoardColor }
type RelationMeta = NamedEntity & { sourceCollectionId: string, targetCollectionId: string }
export type Catalog = {
  schemaVersion: number
  sections: SectionMeta[]
  planner?: SectionMeta
  notes?: SectionMeta
  boards?: SectionMeta
  collections: CollectionMeta[]
  fields: FieldMeta[]
  options: OptionMeta[]
  tableFilters?: TableFilterMeta[]
  relations: RelationMeta[]
}
export type ChartMeta = Entity & {
  title: string
  sectionId: string
  type: typeof chartTypes[number]
  query: Query
}

type CellError = { error: 'DIVISION_BY_ZERO' | 'MIXED_CURRENCIES' | 'MULTIPLE_RECORDS' | 'INVALID_INTEGER' }
export type CellValue = FieldValue | { id: string, label: string } | Money[] | CellError
export type QueryColumn = { key: string, type: FieldType, unit?: string | null }
export type RecordRow = Record<string, CellValue> & { id: string, version: number }
export type QueryTotals = {
  count: number
  sums: { amount: string, fieldId: string, currency?: string, unit?: string }[]
}
export type TableGroup = QueryTotals & { key: string, label: string, offset: number }
export type QueryResult = TimeBoundary & {
  columns: QueryColumn[]
  rows: Record<string, CellValue>[]
  plannedIds?: string[]
  totals?: QueryTotals
  groups?: TableGroup[]
  parts?: PartPreview[]
  files?: Record<string, FileInfo[]>
  fileNames?: Record<string, string[]>
}
export type Session = {
  expiresAt: string | null
  timeZone: string
  currency: string
  generation: string
  account: { id: string, name: string, admin: boolean }
  localAccess?: boolean
}
