import type { Pool } from 'pg'
import type { ToolScope } from '../engine/agent-access'
import { EngineError, runQuery } from '../engine'
import type { describeCatalog } from '../engine'

type Catalog = Awaited<ReturnType<typeof describeCatalog>>
type DirectoryEntry = { id: string, label: string, excludedFromTotals?: true }

const maxRows = 30
const maxQueries = 12
const maxContextBytes = 12 * 1024
const maxLabelLength = 160

function readableLabel(value: unknown): string | undefined {
  let label: string
  if (typeof value === 'string' || typeof value === 'number') {
    label = String(value)
  } else if (typeof value === 'boolean') {
    label = value ? 'Да' : 'Нет'
  } else if (typeof value === 'object' && value !== null
    && 'amount' in value && typeof value.amount === 'string'
    && 'currency' in value && typeof value.currency === 'string') {
    label = `${value.amount} ${value.currency}`
  } else {
    return
  }
  const clean = label.trim().replace(/\s+/gu, ' ')
  if (clean.length && clean.length <= maxLabelLength && !/[\p{Cc}\p{Cf}]/u.test(clean)) {
    return clean
  }
}

export async function smallDirectories(pool: Pool, catalog: Catalog, timeZone: string, scope?: ToolScope) {
  const activeCollections = new Set(catalog.collections.filter(collection => !collection.archived).map(({ id }) => id))
  const fields = catalog.fields.filter(field => !field.archived && activeCollections.has(field.collectionId))
  const fieldsById = new Map(fields.map(field => [field.id, field]))
  const optionsById = new Map(catalog.options.filter(option => !option.archived).map(option => [option.id, option]))
  const targets = new Set(fields.flatMap(field =>
    field.type === 'link' && field.targetCollectionId ? [field.targetCollectionId] : [],
  ))
  const directories: Record<string, DirectoryEntry[]> = {}

  let queries = 0
  for (const collection of catalog.collections) {
    if (!activeCollections.has(collection.id) || !targets.has(collection.id)) continue
    const title = collection.titleFieldId ? fieldsById.get(collection.titleFieldId)
      : fields.find(field => field.collectionId === collection.id && field.type === 'text')
    if (!title || title.collectionId !== collection.id || title.type === 'link') continue
    if (queries >= maxQueries) break
    queries++

    try {
      const flag = collection.excludeFromTotalsFieldId
      const { rows } = await runQuery({
        collectionId: collection.id,
        select: [{ key: 'title', field: { fieldId: title.id } }, ...(flag ? [{ key: 'excluded', field: { fieldId: flag } }] : [])],
        limit: maxRows + 1,
      }, { pool, timeZone, scope })
      if (!rows.length || rows.length > maxRows) continue

      const entries: DirectoryEntry[] = []
      for (const { id, title: value, excluded } of rows) {
        let labelValue: unknown = value
        if (title.type === 'choice') {
          const option = typeof value === 'object' && value !== null && 'id' in value
            ? optionsById.get(value.id)
            : undefined
          labelValue = option?.fieldId === title.id ? option.name : undefined
        }
        const label = readableLabel(labelValue)
        if (typeof id !== 'string' || !label) break
        entries.push(excluded === true ? { id, label, excludedFromTotals: true } : { id, label })
      }

      // Контекст должен описывать все активные записи справочника.
      if (entries.length !== rows.length) continue
      const proposed = { ...directories, [collection.id]: entries }
      if (Buffer.byteLength(JSON.stringify(proposed), 'utf8') <= maxContextBytes) {
        directories[collection.id] = entries
      }
    } catch (error) {
      // Поле или коллекция могли быть архивированы после чтения каталога.
      if (!(error instanceof EngineError) || error.code !== 'NOT_FOUND') throw error
    }
  }
  return directories
}
