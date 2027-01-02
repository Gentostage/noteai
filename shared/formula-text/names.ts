import { fieldTypeLabels } from '../fields'
import type { CollectionMeta, FieldMeta } from '../model'
import { calculationFields } from '../record-labels'
import { normalizeName } from './syntax'
import { FormulaTextError, type FormulaHint, type FormulaRange, type FormulaRecord, type FormulaRef, type FormulaScope } from './types'

export type Name = FormulaRange & { text: string, quoted: boolean, closed: boolean }
type Entity = { id: string, name: string, detail?: string }
type Kind = 'collection' | 'field' | 'record' | 'option' | 'link'

export const nameDelimiter = /[.@[\]();%+\-*/\\:×÷−=<>]/u
const named = { collection: 'таблицу', field: 'столбец', record: 'запись', option: 'вариант', link: 'связь' }

export function fail(range: FormulaRange, message: string, choices?: FormulaHint[]): never {
  throw new FormulaTextError({ from: range.from, to: range.to, message, ...(choices?.length && { choices }) })
}

export function scanName(text: string, from: number, delimiter = nameDelimiter): Name {
  if (text[from] === '[') {
    let value = ''
    let to = from + 1
    while (to < text.length) {
      const current = text[to++]!
      if (current === ']') {
        if (text[to] !== ']') return { from, to, text: value, quoted: true, closed: true }
        to++
      }
      if (current === '\\') {
        const escaped = text[to]
        if (escaped === '\\' || escaped === 'n' || escaped === 'r') {
          value += escaped === 'n' ? '\n' : escaped === 'r' ? '\r' : escaped
          to++
          continue
        }
      }
      value += current
    }
    return { from, to, text: value, quoted: true, closed: false }
  }
  let end = from
  while (end < text.length && !delimiter.test(text[end]!)) end++
  const value = text.slice(from, end).trimEnd()
  return { from, to: from + value.length, text: value, quoted: false, closed: true }
}

export function quoteName(name: string) {
  return `[${name.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll(']', ']]')}]`
}

export function printName(name: string, force = false) {
  return force || !name || name !== name.trim() || nameDelimiter.test(name) || /[\r\n]/u.test(name) || /^\d/u.test(name)
    ? quoteName(name) : name
}

export function entityHint(kind: Kind, entity: Entity, siblings: readonly Entity[] = []): FormulaHint {
  const duplicates = siblings.filter(item => normalizeName(item.name) === normalizeName(entity.name))
  const indistinguishable = duplicates.filter(item => item.detail === entity.detail)
  const shortId = indistinguishable.some(item => item.id !== entity.id && item.id.startsWith(entity.id.slice(0, 6)))
    ? entity.id.slice(-6) : entity.id.slice(0, 6)
  const detail = indistinguishable.length > 1
    ? [entity.detail, shortId].filter(Boolean).join(' · ')
    : entity.detail
  return { label: entity.name, ...(detail && { detail }), insert: printName(entity.name, duplicates.length > 1), ref: { kind, id: entity.id } }
}

export function recordHint(row: FormulaRecord): FormulaHint {
  return entityHint('record', row)
}

export function recordHints(rows: readonly FormulaRecord[]): FormulaHint[] {
  return rows.map(row => entityHint('record', row, rows.filter(item => item.collectionId === row.collectionId)))
}

export function resolveName<T extends Entity>(kind: Kind, token: Name, items: readonly T[], ref?: FormulaRef): T {
  if (ref) {
    const found = items.find(item => item.id === ref.id)
    if (found) return found
    fail(token, `Выбранный объект недоступен. Выберите ${named[kind]} заново.`)
  }
  const matches = items.filter(item => normalizeName(item.name) === normalizeName(token.text))
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) {
    fail(token, `Имя «${token.text}» встречается несколько раз. Выберите ${named[kind]}.`,
      matches.map(item => entityHint(kind, item, matches)))
  }
  fail(token, `Не нашёл ${named[kind]} «${token.text}».`)
}

export function availableNames(scope: FormulaScope) {
  const collections = scope.catalog.collections.filter(item => !item.archived && item.sectionId === scope.sectionId)
  const ids = new Set(collections.map(item => item.id))
  const fields = scope.catalog.fields.filter(item => !item.archived && ids.has(item.collectionId))
  const hidden = calculationFields(scope.catalog)
  const collectionFields = (collection: CollectionMeta) => fields.filter(item => item.collectionId === collection.id)
  return {
    collections: collections.map(item => ({ ...item, detail: 'Таблица' })),
    fields: (collection: CollectionMeta, includeHidden = false) => collectionFields(collection)
      .filter(item => includeHidden || !hidden.has(item.id))
      .map(item => ({ ...item, detail: [fieldTypeLabels[item.type], item.unit].filter(Boolean).join(' · ') })),
    records: (collection: CollectionMeta) => scope.records.filter(item => item.collectionId === collection.id),
    options: (field: FieldMeta) => scope.catalog.options.filter(item => !item.archived && item.fieldId === field.id),
    date(collection: CollectionMeta) {
      const dates = collectionFields(collection).filter(item => item.type === 'date' || item.type === 'datetime')
      return collection.event?.dateFieldId ? dates.find(item => item.id === collection.event?.dateFieldId)
        : dates.length === 1 ? dates[0] : undefined
    },
  }
}

export type AvailableNames = ReturnType<typeof availableNames>
