import { and, eq, inArray, or, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { EventSpec } from '../../shared/events'
import type { ComputedField, InsideField } from '../../shared/commands'
import type { BoardColor } from '../../shared/boards'
import type { TableColumn } from '../../shared/table-columns'
import { withTransaction, type Tx } from '../db'
import { collections, fields, options, relations, sections } from '../db/schema'
import type { CatalogObject, Change, Field, Relation } from '../db/schema'
import type { ToolScope } from './agent-access'
import { checkQueryDependencies } from './query-dependencies'
import { EngineError, parse } from './errors'
import { validateEventSpec } from './event-config'
import { checkEventField, checkEventRemoval } from './event-dependencies'
import { validateInside } from './inside'
import { column, relationTable, table } from './names'
import { chatAccess, isScopeViolation, type ChatAccess } from './scope'
import { catalogColumns } from './table-column-settings'
import { visibleTableFilters } from './table-filters'

const entities = { section: sections, collection: collections, field: fields, option: options, relation: relations }
export type CatalogKind = keyof typeof entities
type Collection = typeof collections.$inferSelect
export type CatalogLookup = {
  collection: (id: string) => typeof collections.$inferSelect
  fields: (collectionId: string) => Map<string, Field>
  field: (id: string) => Field
  relation: (id: string) => Relation
  historical: boolean
}

function active<T extends CatalogObject>(value: T | undefined, label: string, id: string, archived = false): T {
  if (!value || (!archived && value.archived)) {
    throw new EngineError('NOT_FOUND', `${label}. Объект не найден или в архиве.`, { id })
  }
  return value
}

export async function getSection(tx: Tx, id: string, archived = false) {
  const [row] = await tx.select().from(sections).where(eq(sections.id, id))
  return active(row, 'Раздел', id, archived)
}

function checkCustomSection(section: Pick<typeof sections.$inferSelect, 'id' | 'builtin'>) {
  if (section.builtin) {
    const name = { planner: 'Ежедневника', notes: 'Заметок', boards: 'Досок' }[section.builtin]
    throw new EngineError('VALIDATION', `Структура «${name}» задана приложением.`, { sectionId: section.id }, 'sectionId, встроенный раздел')
  }
}

export async function getCustomSection(tx: Tx, id: string, archived = false) {
  const section = await getSection(tx, id, archived)
  checkCustomSection(section)
  return section
}

export async function getCollection(tx: Tx, id: string, archived = false) {
  const [row] = await tx.select().from(collections).where(eq(collections.id, id))
  const collection = active(row, 'Таблица', id, archived)
  await getCustomSection(tx, collection.sectionId)
  return collection
}

export async function getField(tx: Tx, id: string, archived = false) {
  const [row] = await tx.select().from(fields).where(eq(fields.id, id))
  const field = active(row, 'Поле', id, archived)
  await getCollection(tx, field.collectionId)
  return field
}

export async function getRelation(tx: Tx, id: string, archived = false) {
  const [row] = await tx.select().from(relations).where(eq(relations.id, id))
  const relation = active(row, 'Тип связи', id, archived)
  await getCollection(tx, relation.sourceCollectionId)
  await getCollection(tx, relation.targetCollectionId)
  return relation
}

export async function getOption(tx: Tx, id: string, archived = false) {
  const [row] = await tx.select().from(options).where(eq(options.id, id))
  const option = active(row, 'Вариант выбора', id, archived)
  const field = await getField(tx, option.fieldId)
  if (field.type !== 'choice') throw new EngineError('CONFLICT', 'Столбец изменился. Сначала верните прежний список.')
  return option
}

export function listFields(tx: Tx, collectionId: string) {
  return tx.select().from(fields).where(and(eq(fields.collectionId, collectionId), eq(fields.archived, false))).orderBy(fields.position)
}

export function incomingLinks(tx: Tx, collectionId: string) {
  return tx.select().from(fields).where(and(eq(fields.targetCollectionId, collectionId), eq(fields.archived, false))).orderBy(fields.position)
}

export function collectionRelations(tx: Tx, collectionId: string) {
  return tx.select().from(relations).where(and(eq(relations.archived, false),
    or(eq(relations.sourceCollectionId, collectionId), eq(relations.targetCollectionId, collectionId))))
}

export function dependency(reason: string, id: string): never {
  throw new EngineError('DEPENDENCY', reason, { id })
}

export async function checkInsideDependency(tx: Tx, field: Field, access?: ChatAccess) {
  const [link] = await tx.select().from(fields)
    .where(and(eq(fields.collectionId, field.collectionId), eq(fields.archived, false),
      or(sql`${fields.inside}->>'groupFieldId' = ${field.id}`, sql`${fields.inside}->>'orderFieldId' = ${field.id}`)))
    .limit(1)
  if (link) {
    await access?.inside(link, link.inside)
    const role = link.inside?.groupFieldId === field.id ? 'группировку' : 'порядок'
    dependency(`Столбец «${field.name}» задаёт ${role} строк внутри записи. Попросите в чате раздела выбрать для этого другой столбец у ссылки «${link.name}».`, link.id)
  }
}

export async function inUse(tx: Tx, target: SQL, condition: SQL = sql`true`) {
  const result = await tx.execute(sql`select 1 from ${target} where not deleted and (${condition}) limit 1`)
  return result.rows.length > 0
}

async function checkCollectionArchive(tx: Tx, id: string, undoCreation: boolean, scope = new Set([id]), access?: ChatAccess, sectionId?: string) {
  await checkQueryDependencies(tx, 'collection', id, scope, access, sectionId)
  const field = (await incomingLinks(tx, id)).find(link => !scope.has(link.collectionId))
  if (field) {
    await access?.collection(field.collectionId)
    dependency(`С этой таблицей связан столбец «${field.name}».`, field.id)
  }
  const relation = (await collectionRelations(tx, id)).find(link =>
    undoCreation || !scope.has(link.sourceCollectionId) || !scope.has(link.targetCollectionId),
  )
  if (relation) {
    await access?.entity('relation', relation.id)
    dependency(`Используется связь «${relation.name}».`, relation.id)
  }
  if (undoCreation && ((await listFields(tx, id)).length || await inUse(tx, table(id)))) {
    dependency('После создания таблицы в неё добавили столбцы или записи.', id)
  }
}

async function checkFieldArchive(tx: Tx, field: Field, collection: Collection, mode: 'archive' | 'undo' | 'undoCreation', access?: ChatAccess) {
  const detachLabelOf = mode === 'archive' ? collection.id : undefined
  await checkQueryDependencies(tx, 'field', field.id, undefined, access)
  if (field.inside) await access?.inside(field, field.inside)
  if (collection.event?.labelFieldId === field.id && field.targetCollectionId) {
    await access?.collection(field.targetCollectionId, 'labelFieldId')
  }
  await checkEventField(tx, field.id, false, { detachLabelOf, access })
  if (mode !== 'archive' && collection.titleFieldId === field.id) {
    dependency(`«${field.name}» служит названием записи. Попросите в чате раздела назначить другой столбец для названий.`, field.id)
  }
  if (collection.excludeFromTotalsFieldId === field.id) {
    dependency(`«${field.name}» исключает записи из итогов. Попросите в чате раздела снять это назначение.`, field.id)
  }
  await checkInsideDependency(tx, field, access)
  const undoCreation = mode === 'undoCreation'
  if (!field.computed && (undoCreation || field.type === 'link')
    && await inUse(tx, table(field.collectionId), sql`${column(field.id)} is not null`)) {
    const required = field.required ? ' Сначала снимите галочку «Обязательный» и сохраните столбец.' : ''
    dependency(field.type === 'link'
      ? `В столбце «${field.name}» есть ссылки на записи.${required} Очистите их в этом столбце, затем уберите его в архив.`
      : `В столбце «${field.name}» есть значения.${required} Очистите их перед отменой создания столбца.`, field.id)
  }
  if (undoCreation && field.type === 'choice') {
    const [option] = await tx.select().from(options).where(and(eq(options.fieldId, field.id), eq(options.archived, false)))
    if (option) dependency('После создания поля добавлен вариант выбора.', option.id)
  }
}

async function prepareFieldArchive(tx: Tx, field: Field, access?: ChatAccess) {
  const collection = await getCollection(tx, field.collectionId)
  await checkFieldArchive(tx, field, collection, 'archive', access)
  const patch: CatalogPatch = {}
  if (collection.titleFieldId === field.id) patch.titleFieldId = null
  if (collection.event?.labelFieldId === field.id) {
    const event = { ...collection.event }
    delete event.labelFieldId
    await validateEventSpec(tx, collection.id, event, access)
    patch.event = event
  }
  return { collection, patch }
}

export async function readFieldArchive(fieldId: string, { pool }: { pool: Pool }): Promise<{ reason?: string }> {
  const id = parse(z.uuid().toLowerCase(), fieldId)
  return withTransaction(pool, async (tx) => {
    const field = await getField(tx, id)
    try {
      await prepareFieldArchive(tx, field)
      return {}
    }
    catch (error) {
      if (error instanceof EngineError && error.code === 'DEPENDENCY') return { reason: error.message }
      throw error
    }
  }, 'read')
}

async function checkFieldRestore(tx: Tx, field: Field) {
  if (field.type !== 'link' && field.type !== 'choice') return
  if (field.targetCollectionId) await getCollection(tx, field.targetCollectionId)
  // Пока поле было скрыто, запись могли восстановить без проверки его старых значений.
  const value = sql`src.${column(field.id)}`
  const target = field.targetCollectionId
    ? sql`select 1 from ${table(field.targetCollectionId)} where id = ${value} and not deleted`
    : sql`select 1 from ${options} where id = ${value} and field_id = ${field.id} and not archived`
  if (await inUse(tx, sql`${table(field.collectionId)} src`, sql`${value} is not null and not exists (${target})`)) {
    dependency(`В поле «${field.name}» осталась ссылка на удалённую запись или вариант выбора.`, field.id)
  }
}

async function checkArchive(tx: Tx, kind: CatalogKind, object: CatalogObject, undoCreation: boolean, access?: ChatAccess) {
  const id = object.id
  if (kind !== 'collection' && kind !== 'field') await checkQueryDependencies(tx, kind, id, undefined, access)
  switch (kind) {
    case 'section': {
      const children = await tx.select().from(collections).where(and(eq(collections.sectionId, id), eq(collections.archived, false)))
      if (undoCreation && children.length) dependency('После создания раздела в нём появились таблицы.', id)
      const scope = new Set(children.map(c => c.id))
      for (const child of children) await checkCollectionArchive(tx, child.id, false, scope, access, id)
      break
    }
    case 'collection':
      await checkCollectionArchive(tx, id, undoCreation, undefined, access)
      break
    case 'field': {
      const field = object as Field
      await checkFieldArchive(tx, field, await getCollection(tx, field.collectionId), undoCreation ? 'undoCreation' : 'undo', access)
      break
    }
    case 'relation':
      if (await inUse(tx, relationTable(id))) dependency('Сначала разорвите связи между записями.', id)
      break
    case 'option': {
      const field = await getField(tx, (object as typeof options.$inferSelect).fieldId)
      if (await inUse(tx, table(field.collectionId), sql`${column(field.id)} = ${id}`)) {
        dependency('Вариант выбора используется в записях.', id)
      }
    }
  }
}

export function checkVersion(current: { id: string, version: number }, expected?: number) {
  if (expected !== undefined && expected !== current.version) {
    throw new EngineError('CONFLICT', 'Объект изменился после указанной версии. Обновите данные.', {
      id: current.id, expected, actual: current.version,
    })
  }
}

const readers = { section: getSection, collection: getCollection, field: getField, option: getOption, relation: getRelation }

type CatalogPatch = {
  required?: boolean
  inside?: InsideField | null
  columns?: TableColumn[] | null
  color?: BoardColor
  name?: string, archived?: boolean, titleFieldId?: string | null, excludeFromTotalsFieldId?: string | null
  event?: EventSpec | null, computed?: ComputedField, hiddenOnHome?: boolean, position?: number
}

async function updateCatalog(tx: Tx, kind: CatalogKind, before: CatalogObject, patch: CatalogPatch): Promise<Change> {
  const entity = entities[kind]
  const update = { ...patch, version: before.version + 1 }
  await tx.update(entity).set(update).where(eq(entity.id, before.id))
  return { kind, parentId: null, before, after: { ...before, ...update } }
}

export async function archiveField(tx: Tx, field: Field, expectedVersion?: number, access?: ChatAccess): Promise<Change[]> {
  checkVersion(field, expectedVersion)
  const { collection, patch } = await prepareFieldArchive(tx, field, access)
  const changes = []
  // При отмене сначала возвращается столбец, затем его назначения в таблице.
  if (patch.titleFieldId === null || patch.event) changes.push(await updateCatalog(tx, 'collection', collection, patch))
  changes.push(await updateCatalog(tx, 'field', field, { archived: true, ...(field.inside && { inside: null }) }))
  return changes
}

export function validateCollectionField(collectionId: string, field: Field, role: 'title' | 'exclusion') {
  const invalid = field.collectionId !== collectionId || field.computed
  if (role === 'title' && (invalid || field.type === 'link')) {
    throw new EngineError('VALIDATION', 'Выберите для названия обычный столбец той же таблицы без связи с другими записями.', {},
      'commands[].fieldId, нужен обычный столбец для названия')
  }
  if (role === 'exclusion' && (invalid || field.type !== 'boolean')) {
    throw new EngineError('VALIDATION', 'Для исключения из итогов выберите столбец «Да/нет» этого справочника.', {},
      'commands[].fieldId, нужно логическое поле')
  }
}

async function checkCollectionFields(tx: Tx, collectionId: string, patch: CatalogPatch) {
  if (patch.titleFieldId) {
    validateCollectionField(collectionId, await getField(tx, patch.titleFieldId), 'title')
  }
  if (patch.excludeFromTotalsFieldId) {
    validateCollectionField(collectionId, await getField(tx, patch.excludeFromTotalsFieldId), 'exclusion')
  }
}

export async function changeCatalog(
  tx: Tx, kind: CatalogKind, id: string, patch: CatalogPatch,
  control?: { expectedVersion?: number, creation?: boolean }, access?: ChatAccess,
): Promise<Change> {
  const before = await readers[kind](tx, id, control?.creation !== undefined)
  if ('builtin' in before) checkCustomSection(before)
  checkVersion(before, control?.expectedVersion)
  const restoringCollection = kind === 'collection' && before.archived && patch.archived === false
  if ('event' in patch && 'event' in before) {
    if (patch.event && !before.archived) await validateEventSpec(tx, id, patch.event, access)
    if (before.event) await checkEventRemoval(tx, id, before.event, patch.event ?? null, access)
  }
  if (!restoringCollection) await checkCollectionFields(tx, kind === 'collection' ? id : '', patch)
  if (patch.archived) await checkArchive(tx, kind, before, control?.creation ?? false, access)
  if (kind === 'field') {
    const field = before as Field
    if (field.archived && patch.archived === false) await checkFieldRestore(tx, field)
    if (patch.inside && !patch.archived) {
      await access?.inside(field, patch.inside)
      const source = await getCollection(tx, field.collectionId)
      const target = field.targetCollectionId ? await getCollection(tx, field.targetCollectionId) : undefined
      const siblings = new Map((await listFields(tx, field.collectionId)).map(sibling => [sibling.id, sibling]))
      validateInside({ ...field, ...patch }, patch.inside, source, target, siblings)
    }
    if (patch.archived && field.inside) patch = { ...patch, inside: null }
  }
  const change = await updateCatalog(tx, kind, before, patch)
  // При возврате таблицы её столбцы доступны для проверки только после снятия архивного признака.
  if (restoringCollection) await checkCollectionFields(tx, id, patch)
  if (before.archived && patch.event) await validateEventSpec(tx, id, patch.event, access)
  return change
}

export async function moveSection(tx: Tx, sectionId: string, beforeId: string | null, expectedVersion?: number): Promise<Change[]> {
  const activeSections = await tx.select().from(sections).where(eq(sections.archived, false)).orderBy(sections.position, sections.id)
  const source = activeSections.find(row => row.id === sectionId)
  if (!source) throw new EngineError('NOT_FOUND', 'Раздел не найден или в архиве.', { sectionId })
  checkCustomSection(source)
  const anchor = beforeId ? activeSections.find(row => row.id === beforeId) : undefined
  if (anchor) checkCustomSection(anchor)
  checkVersion(source, expectedVersion)
  const rows = activeSections.filter(row => !row.builtin)
  const order = rows.filter(row => row.id !== sectionId)
  const index = beforeId ? order.findIndex(row => row.id === beforeId) : order.length
  if (index < 0) throw new EngineError('NOT_FOUND', 'Раздел для перестановки не найден или в архиве.', { beforeId })
  order.splice(index, 0, source)
  const moved = order.flatMap((before, i) => {
    const position = rows[i]!.position
    if (before.position === position) return []
    const after = { ...before, position, version: before.version + 1 }
    const snapshot = before.id === sectionId ? after : { ...after, setupStep: true }
    return [{ kind: 'section', parentId: null, before, after: snapshot } satisfies Change]
  })
  if (!moved.length) throw new EngineError('VALIDATION', 'Раздел уже находится на этом месте.', {}, 'commands[].beforeId, порядок не изменился')
  const pairs = moved.map(({ after }) => sql`(${after.id}::uuid, ${after.position}::int)`)
  await tx.execute(sql`update ${sections} s set position = p.pos, version = s.version + 1
    from (values ${sql.join(pairs, sql`, `)}) p(id, pos) where s.id = p.id`)
  return moved
}

export async function readCatalog(tx: Tx, schemaVersion: number, access?: ChatAccess, sectionId?: string, manual = !access) {
  const requested = sectionId === undefined ? undefined : parse(z.uuid().toLowerCase(), sectionId)
  if (requested) access?.section(requested)
  const visible = requested ?? access?.sectionId
  const activeSections = await tx.select().from(sections)
    .where(and(eq(sections.archived, false), visible ? eq(sections.id, visible) : undefined)).orderBy(sections.position, sections.id)
  const planner = activeSections.find(section => section.builtin === 'planner')
  const notes = activeSections.find(section => section.builtin === 'notes')
  const boards = activeSections.find(section => section.builtin === 'boards')
  const customSections = activeSections.filter(section => !section.builtin)
  const activeCollections = await tx.select().from(collections)
    .where(and(eq(collections.archived, false), inArray(collections.sectionId, customSections.map(s => s.id))))
    .orderBy(collections.position)
  const collectionIds = new Set(activeCollections.map(c => c.id))
  const candidates = await tx.select().from(fields)
    .where(and(eq(fields.archived, false), inArray(fields.collectionId, [...collectionIds]))).orderBy(fields.position, fields.id)
  const activeFields: Field[] = []
  for (const field of candidates) {
    if (access?.sectionId && field.computed) {
      try {
        await access.computed(field.computed)
      }
      catch (error) {
        if (isScopeViolation(error)) continue
        throw error
      }
    }
    activeFields.push(access?.sectionId && field.targetCollectionId && !collectionIds.has(field.targetCollectionId)
      ? { ...field, targetCollectionId: null } : field)
  }
  const fieldIds = new Set(activeFields.map(f => f.id))
  const activeOptions = await tx.select().from(options)
    .where(and(eq(options.archived, false), inArray(options.fieldId, [...fieldIds]))).orderBy(options.position)
  const activeRelations = await tx.select().from(relations)
    .where(and(eq(relations.archived, false), inArray(relations.sourceCollectionId, [...collectionIds]),
      inArray(relations.targetCollectionId, [...collectionIds])))
    .orderBy(relations.position)
  const own = new Map<string, Field[]>()
  const incoming = new Map<string, Field[]>()
  for (const field of activeFields) {
    const siblings = own.get(field.collectionId) ?? []
    siblings.push(field)
    own.set(field.collectionId, siblings)
    if (field.inside && field.targetCollectionId) {
      const links = incoming.get(field.targetCollectionId) ?? []
      links.push(field)
      incoming.set(field.targetCollectionId, links)
    }
  }
  return {
    schemaVersion, sections: customSections, ...(planner && { planner }), ...(notes && { notes }), ...(boards && { boards }),
    collections: activeCollections.map(row => ({ ...row, columns: catalogColumns(row, own.get(row.id) ?? [], incoming.get(row.id) ?? [], manual) })),
    fields: activeFields, options: activeOptions, relations: activeRelations,
    ...(manual && { tableFilters: await visibleTableFilters(tx, activeCollections, activeFields) }),
  }
}

export function describeCatalog({ pool, scope, sectionId }: { pool: Pool, scope?: ToolScope, sectionId?: string }) {
  return withTransaction(pool, async (tx, schemaVersion) =>
    readCatalog(tx, schemaVersion, await chatAccess(tx, scope), sectionId, !scope), 'read')
}
