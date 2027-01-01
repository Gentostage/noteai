import type { EventSpec } from '../../shared/events'
import type { Change, Field } from '../db/schema'
import type { CommandContext } from './commands'
import { inferEventRoles } from './event-config'
import { EngineError } from './errors'
import { invalidDeadline } from './obligation-data'
import { compatibleNorm, eventCatalog, type EventTable } from './obligation-query'

// В чате простая новая таблица со сроком, величиной и объектом должна быть
// видна на Главной даже при пропуске setEvent. Старые сроки подключаются явно.
export async function setupNewEvents(context: CommandContext, changes: Change[], disabled: Set<string>) {
  const { tx } = context
  const created = new Set<string>()
  const sections = new Set<string>()
  for (const { kind, before, after } of changes) {
    if (kind !== 'collection' || !('event' in after)) continue
    if (!before) created.add(after.id)
    if (!before || after.event?.obligation?.objectFieldId) sections.add(after.sectionId)
  }
  if (!sections.size) return
  const catalog = await eventCatalog(tx, [...sections])
  // Знак отдельного перемещения не должен менять смысл всей истории сроков.
  for (const { kind, before, after } of changes) {
    if (kind !== 'collection' || !before || !('event' in before) || !('event' in after)) continue
    const old = before.event?.obligation
    const next = after.event?.obligation
    if (!old?.objectFieldId || !old.direction || next?.linkFieldId !== old.linkFieldId
      || next.objectFieldId !== old.objectFieldId || next.direction === old.direction) continue
    const actions = [...catalog.values()].find(item => item.fields.has(old.linkFieldId))
    const to = actions?.meta.event?.transfer?.toFieldId
    if (to && changes.some(c => c.kind === 'record' && c.parentId === actions.meta.id && 'values' in c.after && c.after.values[to])) {
      throw new EngineError('VALIDATION',
        'Сохраните прежний direction срока. У получателя перемещение положительно, у отправителя отрицательно. Меняйте направление всех сроков отдельным планом.',
        {}, 'commands[].event.obligation.direction, измените направление отдельным планом')
    }
  }
  const used = new Set([...catalog.values()].flatMap(({ meta }) => meta.event?.obligation?.linkFieldId ?? []))
  const localLinks = ({ meta, fields }: EventTable) => [...fields.values()].filter(f => f.type === 'link' &&
    f.targetCollectionId && catalog.get(f.targetCollectionId)?.meta.sectionId === meta.sectionId)
  const save = async (item: EventTable, event: EventSpec) => {
    const change = await context.run({ op: 'setEvent', collectionId: item.meta.id, event })
    if (!item.meta.event) {
      const { dateFieldId, valueFieldId, labelFieldId } = event
      Object.assign(change.after, { inferredRoles: { dateFieldId, valueFieldId, labelFieldId } })
    }
    changes.push(change)
  }

  // Две новые одинаково устроенные таблицы без ролей не задают направление.
  // Сопоставляем их по исходному каталогу, независимо от порядка создания.
  const inferred = new Map<string, EventSpec>()
  for (const item of catalog.values()) {
    const { meta } = item
    const links = localLinks(item)
    if (meta.event || disabled.has(meta.id) || !links.length) continue
    const roles = await inferEventRoles(tx, meta, {}, catalog)
    if (!roles?.dateFieldId || !roles.valueFieldId) continue
    roles.labelFieldId ??= links.length === 1 ? links[0]!.id : undefined
    inferred.set(meta.id, roles)
  }
  const configure = new Map<string, EventSpec>()
  const candidates = new Map<string, { event: EventSpec, object: Field, link: Field, action: EventSpec } | null>()
  for (const item of catalog.values()) {
    const { meta, fields } = item
    const event = meta.event ?? inferred.get(meta.id)
    const links = localLinks(item)
    if (!event?.dateFieldId || !event.valueFieldId || !links.length || disabled.has(meta.id)) continue
    if (!meta.event && (created.has(meta.id) || links.some(link => used.has(link.id)))) configure.set(meta.id, event)
    if (!created.has(meta.id) || event.obligation || event.parts || event.transfer || links.some(l => used.has(l.id))) continue
    const value = fields.get(event.valueFieldId)!
    const matches: { object: Field, link: Field, action: EventSpec }[] = []
    for (const other of catalog.values()) {
      if (other.meta.id === meta.id || other.meta.sectionId !== meta.sectionId) continue
      if (created.has(other.meta.id) && (!other.meta.event || meta.event)) continue
      const action = other.meta.event ?? inferred.get(other.meta.id)
      if (!action?.dateFieldId || !action.valueFieldId || action.obligation) continue
      const measure = other.fields.get(action.valueFieldId)
      if (!measure || !compatibleNorm(value, measure)) continue
      for (const link of localLinks(other)) {
        if (used.has(link.id) || link.id === action.transfer?.toFieldId) continue
        for (const object of links) {
          if (object.targetCollectionId === link.targetCollectionId) matches.push({ object, link, action })
        }
      }
    }
    if (matches.length !== 1) continue
    const { object, link, action } = matches[0]!
    if (await invalidDeadline(tx, meta.id, event.dateFieldId, object.id, event.valueFieldId)) continue
    // Если две новые таблицы претендуют на одни и те же действия, выбор должен
    // быть явным. Порядок обхода каталога не определяет, куда попадёт исполнение.
    candidates.set(link.id, candidates.has(link.id) ? null : { event, object, link, action })
  }
  for (const match of candidates.values()) {
    if (!match) continue
    const { event, object, link, action } = match
    if (inferred.has(link.collectionId)) configure.set(link.collectionId, action)
    configure.set(object.collectionId, { ...event, labelFieldId: event.labelFieldId ?? object.id,
      obligation: { objectFieldId: object.id, linkFieldId: link.id } })
  }
  for (const [id, event] of configure) await save(catalog.get(id)!, event)
}
