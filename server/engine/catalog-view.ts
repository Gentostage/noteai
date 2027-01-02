import type { Field, Relation } from '../db/schema'
import type { CatalogLookup } from './catalog'
import { EngineError } from './errors'
import type { EventTable } from './obligation-query'

export function byId<T extends { id: string }>(rows: Iterable<T>) {
  return new Map(Array.from(rows, row => [row.id, row]))
}

// И при восстановлении, и при смене вида видим определения, которые ещё
// не действуют в БД. Архивная формула может ссылаться на архивный столбец.
export function catalogViews(tables: EventTable['meta'][], columns: Field[], links: Relation[], activeSections: Set<string>) {
  function view(historical: boolean) {
    const collections = byId(tables.filter(t => historical || (!t.archived && activeSections.has(t.sectionId))))
    const fields = byId(columns.filter(c => historical || (!c.archived && collections.has(c.collectionId))))
    const relations = byId(links.filter(r => historical
      || (!r.archived && collections.has(r.sourceCollectionId) && collections.has(r.targetCollectionId))))
    const byCollection = Map.groupBy(fields.values(), row => row.collectionId)
    const eventTables = new Map(Array.from(collections, ([id, meta]) => [id, {
      meta, fields: byId(byCollection.get(id) ?? []),
    }]))
    function get<T>(items: Map<string, T>, id: string, label: string) {
      const row = items.get(id)
      if (!row) throw new EngineError('VALIDATION', `${label} отсутствует или архивирован. ID ${id}.`)
      return row
    }
    const catalog: CatalogLookup = {
      historical,
      collection: id => get(collections, id, 'Таблица'),
      fields: id => get(eventTables, id, 'Таблица').fields,
      field: id => get(fields, id, 'Столбец'),
      relation: id => get(relations, id, 'Тип связи'),
    }
    return { catalog, fields, collections, eventTables, byCollection }
  }
  return { active: view(false), history: view(true) }
}
