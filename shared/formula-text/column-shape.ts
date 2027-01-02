import type { RollupField } from '../commands'
import type { FormulaInput } from '../formula'
import type { CollectionMeta, FieldMeta } from '../model'
import { allowedReferences, filterSignature, visibleFilters } from './input-shape'
import type { AvailableNames } from './names'
import type { FormulaScope } from './types'

export function incomingLinks(source: CollectionMeta, owner: CollectionMeta, names: AvailableNames) {
  return names.fields(source).filter(field => field.type === 'link' && field.targetCollectionId === owner.id)
}

export function columnOwner(scope: FormulaScope, names: AvailableNames) {
  return names.collections.find(item => item.id === scope.collectionId)
}

export function previousId(fieldId: string) {
  return `previous:${fieldId}`
}

function hasPrevious(node: FormulaInput): boolean {
  if (node.op === 'previous') return true
  if (node.op === 'round') return hasPrevious(node.value)
  if (node.op === 'firstOf') return node.items.some(hasPrevious)
  return 'left' in node && (hasPrevious(node.left) || hasPrevious(node.right))
}

export function previousField(scope: FormulaScope, owner: CollectionMeta, names: AvailableNames) {
  if (!scope.fieldId || scope.fieldId.startsWith('$') || !scope.originalColumn || !hasPrevious(scope.originalColumn.formula)) return
  return names.fields(owner).find(field => field.id === scope.fieldId && field.computed)
}

export function rollupSource(definition: RollupField, owner: CollectionMeta, names: AvailableNames) {
  const collection = names.collections.find(item => item.id === definition.sourceCollectionId)
  if (!collection) return
  const links = incomingLinks(collection, owner, names)
  const link = links.find(field => field.id === definition.linkFieldId)
  if (link) return { collection, links, link }
}

export function visibleRollup(definition: RollupField, owner: CollectionMeta, names: AvailableNames) {
  const source = rollupSource(definition, owner, names)
  if (!source || definition.baseline || definition.sinceLast || definition.movements || definition.magnitude
    || definition.zeroFieldId || definition.timeline === 'future' || definition.technicalFor && definition.technicalRole !== 'input') return
  const field = definition.fieldId && names.fields(source.collection).find(item => item.id === definition.fieldId)
  if (definition.fieldId && !field) return
  const filters = visibleFilters(definition.filters, source.collection, names)
  if (filters) return { ...source, field: field || undefined, filters }
}

export function allowedRollup(definition: RollupField, owner: CollectionMeta, names: AvailableNames, fieldId?: string) {
  const source = rollupSource(definition, owner, names)
  if (!source || definition.technicalFor && definition.technicalFor !== fieldId) return false
  const fields = names.fields(source.collection, true)
  const references = definition.filters.map(filter => filter.field)
  const since = definition.sinceLast
  for (const id of [definition.fieldId, since?.dateFieldId, since?.partitionFieldId, since?.markerFieldId]) {
    if (id) references.push({ fieldId: id })
  }
  const local = names.fields(owner, true)
  const auxiliary = [definition.zeroFieldId, definition.baseline?.atFieldId, definition.baseline?.valueFieldId]
  return allowedReferences(source.collection, fields, references, names)
    && auxiliary.every(id => !id || local.some(field => field.id === id))
}

export function defaultTimeline(source: CollectionMeta) {
  return source.event?.dateFieldId ? 'current' as const : undefined
}

export function rollupIdentity(definition: RollupField) {
  const { sourceCollectionId, linkFieldId, aggregate } = definition
  return JSON.stringify([sourceCollectionId, linkFieldId, aggregate])
}

export function rollupSettings(definition: RollupField) {
  const { timeline, movements, magnitude, excludeMarked, technicalFor, technicalRole } = definition
  return JSON.stringify([rollupIdentity(definition), timeline, movements, magnitude, excludeMarked, technicalFor, technicalRole])
}

export function rollupProjection(definition: RollupField) {
  return JSON.stringify([rollupIdentity(definition), definition.fieldId, filterSignature(definition.filters)])
}

export function linkedCollection(field: FieldMeta, names: AvailableNames) {
  return field.type === 'link' && names.collections.find(item => item.id === field.targetCollectionId) || undefined
}
