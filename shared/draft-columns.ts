import type { DraftColumn } from './formula-preview'
import type { Catalog, FieldMeta } from './model'

// В новой таблице ID ещё нет. Локальные ссылки совпадают с именами
// в плане создания и остаются прежними при удалении соседнего столбца.
export function withDraftColumns<T extends Pick<Catalog, 'collections' | 'fields'>>(
  catalog: T, sectionId: string, fields: DraftColumn[],
): T {
  const local = { archived: false, version: 1 }
  const collectionId = '$table'
  const columns: FieldMeta[] = fields.map(({ ref, type, name, unit, targetCollectionId }, position) => ({
    ...local, collectionId, id: '$' + ref, name, type, position, unit: unit ?? null, targetCollectionId: targetCollectionId ?? null,
    aggregates: [],
  }))
  return {
    ...catalog,
    collections: [...catalog.collections, { ...local, sectionId, id: collectionId, name: '', position: 0, titleFieldId: null }],
    fields: [...catalog.fields, ...columns],
  }
}
