import type { Aggregate, FieldType } from '../fields'
import type { NamedInput } from '../formula'
import type { CollectionMeta, FieldMeta } from '../model'
import type { Query } from '../query'
import type { WidgetInput } from '../widgets'
import { readFilter } from './conditions'
import { allowedSource, requiresSourceRef, sourceDisplay, sourceMetric, sourceSettings, sourceSignature } from './input-shape'
import { availableNames, fail, resolveName, type Name } from './names'
import { tokenHint, type FormulaReader } from './reader'
import { normalizeName } from './syntax'
import type { FormulaLeaf } from './tree'
import type { FormulaHint, FormulaRange, FormulaScope, RecordLookup } from './types'

export const isNumericField = (field: { type: FieldType }) => field.type === 'integer' || field.type === 'decimal' || field.type === 'money'
const filterHint = tokenHint(';', '; ')
const closeHints = [filterHint, tokenHint(')')]

export abstract class SourceReader<T extends FormulaLeaf> {
  readonly names
  readonly lookups: RecordLookup[] = []
  private readonly lookupKeys = new Set<string>()

  constructor(readonly reader: FormulaReader, readonly scope: FormulaScope, readonly collecting: boolean) {
    this.names = availableNames(scope)
  }

  abstract readNamed(token: Name, extra: FormulaHint[]): T
  abstract readAggregate(op: Aggregate, functionName: Name): T
  abstract readBlock(token: Name): T | undefined
  abstract hasName(token: Name): boolean

  protected collection(token: Name, extra?: FormulaHint[], suggested = this.names.collections) {
    const items = this.names.collections
    this.reader.suggestNames(token, 'collection', suggested, { extra })
    return resolveName('collection', this.reader.takeName(token, 'Укажите таблицу.'), items, this.reader.ref(token, 'collection'))
  }

  protected fields(collection: CollectionMeta, predicate?: (field: FieldMeta) => boolean, token = this.reader.name()) {
    const items = this.names.fields(collection)
    const choices = predicate ? items.filter(predicate) : items
    this.reader.suggestNames(token, 'field', choices)
    this.reader.takeName(token, 'Укажите столбец.')
    return resolveName('field', token, items, this.reader.ref(token, 'field'))
  }

  record(collection: CollectionMeta, token: Name, delimiter?: RegExp) {
    const items = this.names.records(collection)
    this.reader.suggestNames(token, 'record', items, { search: collection.id, delimiter })
    this.reader.takeName(token, 'Укажите запись.')
    const ref = this.reader.ref(token, 'record')
    if (!this.collecting && this.reader.cursor === undefined) return resolveName('record', token, items, ref).id
    if (this.collecting) {
      const lookup = { collectionId: collection.id, name: token.text, ...(ref && { id: ref.id }) }
      const key = JSON.stringify([lookup.collectionId, lookup.id ?? null, normalizeName(lookup.name)])
      if (!this.lookupKeys.has(key)) {
        this.lookupKeys.add(key)
        this.lookups.push(lookup)
      }
    }
    return ref?.id ?? token.text
  }

  protected aggregateParts(op: Aggregate, functionName: Name, collection: CollectionMeta) {
    const start = functionName.from
    const allowed = (field: FieldMeta) => field.id !== this.scope.fieldId
      && field.aggregates.includes(op) && (op === 'count' || isNumericField(field))
    let field: FieldMeta | undefined
    if (op !== 'count' || this.reader.peek() === '.') {
      this.reader.expect('.', 'После имени таблицы укажите столбец через точку.')
      const token = this.reader.name()
      field = this.fields(collection, allowed, token)
      if (field.id === this.scope.fieldId) fail(token, 'Столбец не может ссылаться на себя.')
      if (!allowed(field)) fail(token, 'Выбранный итог недоступен для этого столбца.')
    }
    const filters: Query['filters'] = []
    while (this.reader.accept(';')) {
      const filter = readFilter(this, collection)
      if (filter.op === 'inDateRange' && filters.some(item => item.op === 'inDateRange')) {
        fail(this.range({ from: start }), 'Для одного итога укажите один период.')
      }
      filters.push(filter)
    }
    const fieldHint = op === 'count' && !field && this.names.fields(collection).some(allowed) ? [tokenHint('.')] : []
    this.reader.expect(')', 'Разделите условия точкой с запятой и закройте итог скобкой.', [...fieldHint, ...closeHints])
    return { field, filters }
  }

  protected range({ from }: { from: number }): FormulaRange {
    return { from, to: this.reader.position }
  }
}

export class FormulaSources extends SourceReader<NamedInput> {
  readonly inputs: Record<string, WidgetInput> = {}
  private readonly existing = new Map<string, string>()
  private readonly used = new Map<string, string>()
  private nextName = 1

  constructor(reader: FormulaReader, scope: FormulaScope, collecting: boolean) {
    super(reader, scope, collecting)
    if (collecting || reader.cursor !== undefined) return
    for (const [name, input] of Object.entries(scope.original?.inputs ?? {})) {
      if (input.kind === 'query' && requiresSourceRef(input)) continue
      const signature = sourceSignature(input, this.names)
      if (signature !== undefined) this.existing.set(signature, this.existing.has(signature) ? '' : name)
    }
  }

  hasName(token: Name) {
    return this.names.collections.some(item => normalizeName(item.name) === normalizeName(token.text))
  }

  readNamed(token: Name, extra: FormulaHint[]): NamedInput {
    const collection = this.collection(token, extra)
    this.reader.expect('.', 'После имени таблицы укажите запись через точку.')
    const recordId = this.record(collection, this.reader.name())
    this.reader.expect('.', 'После имени записи укажите столбец через точку.')
    const fieldToken = this.reader.name()
    const field = this.fields(collection, isNumericField, fieldToken)
    if (!isNumericField(field)) fail(fieldToken, 'Выберите числовой столбец записи.')
    return this.add({ kind: 'record', collectionId: collection.id, recordId, fieldId: field.id }, this.range(token))
  }

  readAggregate(op: Aggregate, functionName: Name): NamedInput {
    const ref = this.reader.ref(functionName, 'input')
    const collection = this.collection(this.reader.name())
    const { field, filters } = this.aggregateParts(op, functionName, collection)
    const input: Extract<WidgetInput, { kind: 'query' }> = {
      kind: 'query',
      query: {
        collectionId: collection.id, filters, aggregates: field
          ? [{ key: 'value', op, field: { fieldId: field.id } }]
          : [{ key: 'value', op: 'count' }],
        groupBy: [], select: [], orderBy: [], ratios: [], limit: 100,
      },
    }
    const range = this.range(functionName)
    return ref ? this.useOriginalQuery(input, range, functionName, ref.id) : this.add(input, range)
  }

  private useOriginalQuery(
    input: Extract<WidgetInput, { kind: 'query' }>, range: FormulaRange, token: Name, id: string,
  ): NamedInput {
    const original = this.scope.original?.inputs
    const saved = original && Object.hasOwn(original, id) ? original[id] : undefined
    if (saved?.kind !== 'query' || !allowedSource(saved, this.names)) fail(token, 'Выбранный итог формулы недоступен.')
    if (this.collecting || this.reader.cursor !== undefined) return { op: 'input', name: '' }
    const metric = sourceMetric(saved)
    if (saved.query.collectionId !== input.query.collectionId || metric?.op !== input.query.aggregates[0]!.op) {
      return this.add(input, range)
    }
    if (!sourceDisplay(saved, this.names)) fail(token, 'Этот источник можно оставить или удалить целиком.')
    if (sourceSignature(saved, this.names) === sourceSignature(input, this.names)) return this.add(saved, range, id)
    const visible = input.query.aggregates[0]!
    return this.add({
      ...saved, query: { ...saved.query, filters: input.query.filters, aggregates: [{ ...visible, key: metric.key }] },
    }, range, id)
  }

  readBlock(token: Name): NamedInput | undefined {
    const ref = this.reader.ref(token, 'block')
    if (!ref) return
    this.reader.takeName(token, 'Укажите источник.')
    const inputs = this.scope.original?.inputs
    const input = inputs && Object.hasOwn(inputs, ref.id) ? inputs[ref.id] : undefined
    if (!input || !allowedSource(input, this.names)) fail(token, 'Этот источник формулы недоступен.')
    return this.add(input, token, ref.id)
  }

  private add(input: WidgetInput, range: FormulaRange, originalName?: string): NamedInput {
    // Предварительный проход устанавливает места записей, которые предстоит найти.
    // До их чтения две ссылки могут оказаться одним источником.
    if (this.collecting || this.reader.cursor !== undefined) return { op: 'input', name: '' }
    const signature = sourceSignature(input, this.names)
    let name = originalName ?? (signature ? this.existing.get(signature) || this.used.get(signature) : undefined)
    if (name && Object.hasOwn(this.inputs, name)) {
      const previous = this.inputs[name]!
      if (previous === input || !originalName || signature !== undefined && sourceSignature(previous, this.names) === signature
        && previous.kind === 'query' && input.kind === 'query' && sourceSettings(previous) === sourceSettings(input)) {
        return { op: 'input', name }
      }
      name = undefined
    }
    if (Object.keys(this.inputs).length >= 16) fail(range, 'В формуле допустимо до 16 источников.')
    if (!name) {
      do { name = `input${this.nextName++}` } while (Object.hasOwn(this.scope.original?.inputs ?? {}, name))
    }
    this.inputs[name] = !originalName && signature && this.existing.get(signature) === name
      ? this.scope.original!.inputs[name]! : input
    if (signature && !originalName) this.used.set(signature, name)
    return { op: 'input', name }
  }
}
