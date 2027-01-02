import type { RollupField } from '../commands'
import type { Aggregate } from '../fields'
import type { FormulaInput } from '../formula'
import type { CollectionMeta, FieldMeta } from '../model'
import {
  allowedRollup, columnOwner, defaultTimeline, incomingLinks, linkedCollection, previousField, previousId,
  rollupIdentity, rollupProjection, rollupSettings, visibleRollup,
} from './column-shape'
import { fieldMeasure } from './measures'
import { entityHint, fail, resolveName, type Name } from './names'
import type { FormulaReader } from './reader'
import { isNumericField, SourceReader } from './sources'
import { normalizeName } from './syntax'
import type { FormulaHint, FormulaRange, FormulaRef, FormulaScope } from './types'

export type ColumnLeaf = Extract<FormulaInput, { op: 'field' | 'previous' }>

export class ColumnSources extends SourceReader<ColumnLeaf> {
  readonly owner: CollectionMeta
  readonly rollups: Record<string, RollupField> = {}
  private readonly distinct = new Set<string>()
  private readonly used = new Map<string, string>()
  private nextName = 1

  constructor(reader: FormulaReader, scope: FormulaScope, collecting: boolean) {
    super(reader, scope, collecting)
    const owner = columnOwner(scope, this.names)
    if (!owner) fail(reader.point(), 'Таблица вычисляемого столбца недоступна в разделе.')
    this.owner = owner
  }

  hasName(token: Name) {
    return this.names.fields(this.owner).some(item => normalizeName(item.name) === normalizeName(token.text))
  }

  readNamed(token: Name, extra: FormulaHint[]): ColumnLeaf {
    const items = this.names.fields(this.owner)
    const allowed = items.filter(field => field.id !== this.scope.fieldId && (isNumericField(field) || linkedCollection(field, this.names)))
    this.reader.suggestNames(token, 'field', allowed, { extra })
    this.reader.takeName(token, 'Укажите столбец.')
    const ref = this.reader.ref(token, 'field')
    const followed = this.reader.peek() === '.'
    const possibleLinks = !ref && followed ? items.filter(field => field.type === 'link') : []
    const matches = possibleLinks.some(item => normalizeName(item.name) === normalizeName(token.text)) ? possibleLinks : items
    const field = resolveName('field', token, matches, ref)
    this.checkSelf(field, token)
    if (followed || field.type === 'link') {
      const target = linkedCollection(field, this.names)
      if (!target) fail(token, 'Выберите столбец связи с доступной таблицей раздела.')
      this.reader.expect('.', 'После имени связи укажите числовой столбец через точку.')
      const targetToken = this.reader.name()
      const targetField = this.fields(target, item => item.id !== this.scope.fieldId && isNumericField(item), targetToken)
      this.checkSelf(targetField, targetToken)
      if (!isNumericField(targetField)) fail(targetToken, 'Выберите числовой столбец связанной записи.')
      return this.track({ op: 'field', fieldId: targetField.id, via: field.id }, this.range(token))
    }
    if (!isNumericField(field)) fail(token, 'Выберите числовой столбец или связь.')
    return this.track({ op: 'field', fieldId: field.id }, token)
  }

  readAggregate(aggregate: Aggregate, functionName: Name): ColumnLeaf {
    const ref = this.reader.ref(functionName, 'input')
    const token = this.reader.name()
    const boundLink = this.reader.ref(token, 'link')
    const suggestions = this.names.collections.filter(source => incomingLinks(source, this.owner, this.names).length)
    const collection = boundLink
      ? suggestions.find(item => incomingLinks(item, this.owner, this.names).some(link => link.id === boundLink.id))
      : this.collection(token, undefined, suggestions)
    if (!collection) fail(token, 'Выбранная связь недоступна в разделе.')
    if (boundLink) this.reader.takeName(token, 'Укажите таблицу.')
    const link = this.readIncomingLink(collection, token, boundLink)
    const { field, filters } = this.aggregateParts(aggregate, functionName, collection)
    const timeline = defaultTimeline(collection)
    // Ссылка задаёт нужную сторону. Движок по умолчанию разворачивает сумму по исходящей стороне перемещения.
    const event = collection.event
    const singleSide = aggregate === 'sum' && event?.transfer?.fromFieldId === link.id && event?.valueFieldId === field?.id
    const rollup: RollupField = {
      sourceCollectionId: collection.id, linkFieldId: link.id, aggregate, filters,
      ...(field && { fieldId: field.id }), ...(timeline && { timeline }), ...(singleSide && { movements: false }),
    }
    if (!ref) return this.addRollup(rollup, this.range(functionName))
    const old = this.savedRollup(ref.id, functionName)
    if (rollupIdentity(old) !== rollupIdentity(rollup)) return this.addRollup(rollup, this.range(functionName))
    if (this.collecting || this.reader.cursor !== undefined) return { op: 'field', fieldId: `$${ref.id}` }
    if (!visibleRollup(old, this.owner, this.names)) fail(functionName, 'Этот свод можно оставить или удалить целиком.')
    const definition = rollupProjection(old) === rollupProjection(rollup) ? old : { ...old, fieldId: rollup.fieldId, filters }
    return this.addRollup(definition, this.range(functionName), ref.id)
  }

  private readIncomingLink(collection: CollectionMeta, token: Name, bound?: FormulaRef) {
    const { reader, names, owner } = this
    const links = incomingLinks(collection, owner, names)
    if (!links.length) fail(token, `Таблица «${collection.name}» не ссылается на таблицу «${owner.name}».`)
    if (reader.accept('@')) {
      const next = reader.name()
      reader.suggestNames(next, 'link', links)
      reader.takeName(next, 'Укажите связь после «@».')
      return resolveName('link', next, links, reader.ref(next, 'link'))
    }
    const selected = bound ? links.find(item => item.id === bound.id) : links.length === 1 ? links[0] : undefined
    if (selected) return selected
    const tableHint = entityHint('collection', collection, names.collections)
    fail(token, `Выберите, по какой связи таблицы «${collection.name}» считать итог.`, links.map((link) => {
      const choice = entityHint('link', link, links)
      return { ...choice, insert: tableHint.insert, detail: [collection.name, choice.detail].filter(Boolean).join(' · ') }
    }))
  }

  readBlock(token: Name): ColumnLeaf | undefined {
    const ref = this.reader.ref(token, 'block')
    if (!ref) return
    this.reader.takeName(token, 'Укажите источник.')
    if (ref.id.startsWith('previous:')) {
      const field = previousField(this.scope, this.owner, this.names)
      if (!field || ref.id !== previousId(field.id)) fail(token, 'Прежний свод этого столбца недоступен.')
      return this.track({ op: 'previous' }, token)
    }
    return this.addRollup(this.savedRollup(ref.id, token), token, ref.id)
  }

  measure(leaf: ColumnLeaf) {
    if (leaf.op === 'previous') return fieldMeasure(previousField(this.scope, this.owner, this.names))
    const rollup = this.rollups[leaf.fieldId.slice(1)]
    if (rollup && leaf.fieldId.startsWith('$')) {
      if (rollup.aggregate === 'count') return { money: false }
      const source = this.names.collections.find(item => item.id === rollup.sourceCollectionId)
      return fieldMeasure(source && this.names.fields(source, true).find(field => field.id === rollup.fieldId))
    }
    const via = this.names.fields(this.owner).find(field => field.id === leaf.via)
    const source = via ? linkedCollection(via, this.names) : this.owner
    return fieldMeasure(source && this.names.fields(source).find(field => field.id === leaf.fieldId))
  }

  private checkSelf(field: FieldMeta, range: FormulaRange) {
    if (this.scope.fieldId === field.id) fail(range, 'Столбец не может ссылаться на себя.')
  }

  private track(leaf: ColumnLeaf, range: FormulaRange) {
    if (this.collecting || this.reader.cursor !== undefined) return leaf
    const key = leaf.op === 'previous' ? 'previous' : JSON.stringify([leaf.fieldId, leaf.via])
    this.distinct.add(key)
    if (this.distinct.size > 16) fail(range, 'В формуле допустимо до 16 источников.')
    return leaf
  }

  private savedRollup(name: string, range: FormulaRange) {
    const original = this.scope.originalColumn?.rollups
    const item = original && Object.hasOwn(original, name) ? original[name] : undefined
    if (!item || !/^rollup[1-9]\d*$/u.test(name) || !allowedRollup(item, this.owner, this.names, this.scope.fieldId)) {
      fail(range, 'Сохранённый свод этого столбца недоступен.')
    }
    return item
  }

  private addRollup(rollup: RollupField, range: FormulaRange, preferred?: string) {
    if (this.collecting || this.reader.cursor !== undefined) return { op: 'field' as const, fieldId: '$rollup1' }
    const key = JSON.stringify([rollupProjection(rollup), rollupSettings(rollup)])
    let name = preferred ?? this.used.get(key)
    if (!name || this.rollups[name] && this.rollups[name] !== rollup && this.used.get(key) !== name) {
      if (preferred && this.used.has(key)) name = this.used.get(key)!
      else {
        do { name = `rollup${this.nextName++}` } while (Object.hasOwn(this.scope.originalColumn?.rollups ?? {}, name))
      }
    }
    this.rollups[name] = rollup
    this.used.set(key, name)
    return this.track({ op: 'field', fieldId: `$${name}` }, range)
  }
}
