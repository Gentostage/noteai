import { isDeepStrictEqual } from 'node:util'
import { and, eq, inArray, ne, sql } from 'drizzle-orm'
import type { EntryArea } from '../../shared/planner'
import type { Command, ComputedField, InsideField } from '../../shared/commands'
import { formulaFields } from '../../shared/formula'
import type { QueryField } from '../../shared/query'
import { widgetInputs, type WidgetMeta } from '../../shared/widgets'
import type { Tx } from '../db'
import { chats, collections, entries, fields, goals, messages, options, relations, rules, sections, widgets, widgetTemplates } from '../db/schema'
import type { Change } from '../db/schema'
import { checkAgentScope, isAgent, type ToolScope } from './agent-access'
import type { CatalogKind } from './catalog'
import { EngineError } from './errors'
import { RejectedId } from './rejected-id'
import { fieldTypes } from './field-types'
import { table } from './names'
import { computedQuery, type RowQuery } from './query/computed'
import { widgetRecordReferences } from './widget-records'

export function isHomeWidgetChange({ kind, after }: Pick<Change, 'kind' | 'after'>) {
  return kind === 'widget' && ('homeOrder' in after || 'homeResize' in after || 'homeRemoval' in after)
}

export function isTableLayoutChange({ kind, before, after }: Change) {
  return kind === 'collection' && 'columns' in after
    && !isDeepStrictEqual(before && 'columns' in before ? before.columns ?? null : null, after.columns ?? null)
}

export function isOptionColorChange({ kind, before, after }: Change) {
  return kind === 'option' && before && 'color' in before && 'color' in after && before.color !== after.color
}

export function scopeViolation(): never {
  throw new EngineError('SCOPE_VIOLATION', 'Объект или действие недоступны в этом чате.')
}

export function isScopeViolation(error: unknown) {
  return error instanceof EngineError && error.code === 'SCOPE_VIOLATION'
}

export async function chatAccess(tx: Tx, scope?: ToolScope) {
  checkAgentScope(scope)
  if (!scope || isAgent(scope)) return undefined
  const [chat] = await tx.select({ id: chats.id, sectionId: chats.sectionId }).from(chats)
    .where(and(eq(chats.id, scope.chatId), eq(chats.archived, false))).for('share')
  if (!chat || chat.sectionId !== scope.sectionId) scopeViolation()
  if (chat.sectionId) {
    const [section] = await tx.select({ archived: sections.archived, builtin: sections.builtin }).from(sections)
      .where(eq(sections.id, chat.sectionId))
    if (!section || section.archived) scopeViolation()
    if (section.builtin) return new ChatAccess(tx, chat.id, chat.sectionId, section.builtin)
  }
  return new ChatAccess(tx, chat.id, chat.sectionId)
}

function directoryName(value: unknown) {
  return typeof value === 'string' && value.length <= 200 && /\p{L}/u.test(value) && !/[\p{N}\r\n]/u.test(value)
}

export const setupRuleLimit = 3
export const setupRuleTextLimit = 500

// Вход в порядке применения. parentId связывает запись в памяти с созданием раздела в этой группе.
export function setupRuleOwners(changes: readonly Change[]): ReadonlyMap<string, string> {
  const sections = new Set<string>()
  const notes = new Map<string, string[]>()
  for (const { kind, parentId, before, after } of changes) {
    if (kind === 'section' && !before) sections.add(after.id)
    if (kind !== 'rule' || before || !parentId || !sections.has(parentId) || !('text' in after)
      || after.sectionId !== parentId || after.createdBy !== 'ai' || !after.enabled || after.archived
      || after.version !== 1 || Array.from(after.text).length > setupRuleTextLimit) continue
    const ids = notes.get(parentId) ?? []
    ids.push(after.id)
    notes.set(parentId, ids)
  }
  const owners = new Map<string, string>()
  for (const [sectionId, ids] of notes) {
    if (ids.length > setupRuleLimit) continue
    for (const id of ids) owners.set(id, sectionId)
  }
  return owners
}

export class ChatAccess {
  private readonly collectionOwners = new Map<string, string>()
  private readonly fieldDefinitions = new Map<string, typeof fields.$inferSelect>()
  private readonly activeRecords = new Map<string, Set<string>>()
  private readonly activeOptions = new Map<string, string>()
  private readonly checking = new Set<string>()
  private readonly checked = new Set<string>()

  constructor(private readonly tx: Tx, readonly chatId: string, readonly sectionId: string | null, readonly entryArea?: EntryArea) {}

  get entrySection() {
    return this.entryArea ? null : this.sectionId
  }

  entryFilter() {
    if (this.entryArea) return eq(entries.area, this.entryArea)
    if (this.entrySection) return and(ne(entries.area, 'boards'), eq(entries.labelSectionId, this.entrySection))
  }

  requireArea(area: EntryArea) {
    if (this.entryArea && this.entryArea !== area) scopeViolation()
    if (this.entrySection && area === 'boards') scopeViolation()
  }

  entryLabel(label: string | null) {
    if (this.entrySection && label !== this.entrySection) scopeViolation()
  }

  async entry(id: string, argument = 'id') {
    if (!this.sectionId) return
    const [row] = await this.tx.select({ id: entries.id }).from(entries)
      .where(and(eq(entries.id, id), this.entryFilter()))
    if (!row) this.reject(id, argument)
  }

  reject(id: string, argument: string): never {
    throw new RejectedId(id, this.sectionId, argument)
  }

  section(id: string, argument = 'sectionId') {
    if (this.sectionId !== null && this.sectionId !== id.toLowerCase()) this.reject(id, argument)
  }

  homeSettings() {
    if (this.sectionId !== null) scopeViolation()
  }

  preload(catalog: { collections: readonly (typeof collections.$inferSelect)[], fields: readonly (typeof fields.$inferSelect)[] }) {
    for (const collection of catalog.collections) this.collectionOwners.set(collection.id, collection.sectionId)
    // У поля-ссылки из урезанного каталога может быть скрыта таблица назначения.
    for (const field of catalog.fields) {
      if (field.type !== 'link' || field.targetCollectionId) this.fieldDefinitions.set(field.id, field)
    }
  }

  // Только положительные совпадения из своего каталога. Неизвестный ID
  // проверит обычный путь с указанием конкретного аргумента команды.
  async preloadWidgetReferences(items: Pick<WidgetMeta, 'bindings'>[]) {
    const inputs = items.flatMap(item => Object.values(item.bindings)
      .filter(binding => binding.kind !== 'record').flatMap(widgetInputs))
    const records = new Map<string, Set<string>>()
    const choices = new Set<string>()
    for (const ref of widgetRecordReferences(inputs)) {
      const field = 'fieldId' in ref ? this.fieldDefinitions.get(ref.fieldId) : undefined
      const id = ref.recordId
      if (field && this.collectionOwners.get(field.collectionId) !== this.sectionId) continue
      if (field?.type === 'choice' && !this.activeOptions.has(id)) choices.add(id)
      const tableId = 'collectionId' in ref ? ref.collectionId : field?.targetCollectionId
      if (!tableId || this.collectionOwners.get(tableId) !== this.sectionId || this.activeRecords.get(tableId)?.has(id)) continue
      const ids = records.get(tableId) ?? new Set<string>()
      ids.add(id)
      records.set(tableId, ids)
    }
    for (const [tableId, ids] of records) {
      const { rows } = await this.tx.execute<{ id: string }>(
        sql`select id from ${table(tableId)} where not deleted and id = any(${sql.param([...ids])}::uuid[])`)
      const found = this.activeRecords.get(tableId) ?? new Set<string>()
      for (const row of rows) found.add(row.id)
      this.activeRecords.set(tableId, found)
    }
    if (choices.size) {
      const rows = await this.tx.select({ id: options.id, fieldId: options.fieldId }).from(options)
        .where(and(inArray(options.id, [...choices]), eq(options.archived, false)))
      for (const row of rows) this.activeOptions.set(row.id, row.fieldId)
    }
  }

  hasActiveMarker({ markerFieldId, markerValue }: NonNullable<RowQuery['sinceLast']>) {
    if (typeof markerValue !== 'string') return false
    const field = this.fieldDefinitions.get(markerFieldId)
    if (field?.type === 'choice') return this.activeOptions.get(markerValue) === markerFieldId
    if (field?.type !== 'link' || !field.targetCollectionId) return false
    return this.activeRecords.get(field.targetCollectionId)?.has(markerValue) ?? false
  }

  // На Главной можно читать все области, но новый график или расчёт должен
  // оставаться доступен в чате того раздела, которому он принадлежит.
  publishedIn(sectionId: string) {
    this.section(sectionId)
    return this.sectionId ? this : new ChatAccess(this.tx, this.chatId, sectionId.toLowerCase())
  }

  async message(id: string) {
    const [message] = await this.tx.select({ id: messages.id, replyTo: messages.replyTo, status: messages.status })
      .from(messages).where(and(eq(messages.id, id), eq(messages.chatId, this.chatId)))
    if (!message) this.reject(id, 'messageId')
    return message
  }

  rule(sectionId: string | null) {
    if (sectionId !== this.sectionId) scopeViolation()
  }

  async owner(collectionId: string) {
    let owner = this.collectionOwners.get(collectionId)
    if (owner === undefined) {
      const [row] = await this.tx.select({ sectionId: collections.sectionId }).from(collections)
        .where(eq(collections.id, collectionId))
      owner = row?.sectionId
      if (owner !== undefined) this.collectionOwners.set(collectionId, owner)
    }
    return owner
  }

  // Команды с обычными ID нельзя прикрыть созданием другой таблицы в том же плане.
  // Локальная ссылка ещё не гарантирует, что это справочник. Это проверяется по всем
  // изменениям плана, когда уже известны его ссылки и итоговый столбец названия.
  async dataCommand(cmd: Extract<Command, { op: 'createRecord' | 'updateRecord' | 'deleteRecord' | 'linkRecords' | 'unlinkRecords' | 'setFormula' | 'trackValue' | 'asTransfer' | 'markValue' | 'allocate' | 'fulfill' }>,
    resolve: (value: string) => string) {
    if (this.sectionId !== null) return
    if (cmd.op === 'createRecord' && cmd.excludeFromTotals === undefined && cmd.collectionId.startsWith('$')
      && Object.keys(cmd.values).length === 1 && directoryName(Object.values(cmd.values)[0])) return
    let collectionId: string | undefined
    if ('collectionId' in cmd && cmd.collectionId) collectionId = resolve(cmd.collectionId)
    else if ('fieldId' in cmd) collectionId = cmd.fieldId && (await this.field(resolve(cmd.fieldId)))?.collectionId
    else if ('relationId' in cmd) {
      const [relation] = await this.tx.select({ id: relations.sourceCollectionId }).from(relations)
        .where(eq(relations.id, resolve(cmd.relationId)))
      collectionId = relation?.id
    }
    await this.requireSection(collectionId)
  }

  private async requireSection(collectionId?: string): Promise<never> {
    const sectionId = collectionId && await this.owner(collectionId)
    throw new EngineError('SECTION_REQUIRED', 'Записи изменяет только чат раздела. На Главной предложите отправку в раздел.',
      sectionId ? { sectionId } : {})
  }

  // Тот же критерий применяется к исходной группе при отмене. Новая ссылка
  // из более позднего плана не превращает старые факты в начальные названия.
  async checkSetup(changes: Change[], undo = false) {
    if (this.sectionId !== null || !changes.some(c => c.kind === 'record' || c.kind === 'edge')) return
    const created = new Set(changes.filter(c => c.kind === 'collection' && !c.before).map(c => c.after.id))
    const last = new Map(changes.map(c => [c.after.id, c.after]))
    const targets = new Set<string>()
    for (const field of last.values()) {
      if (!('collectionId' in field) || !('targetCollectionId' in field) || field.archived || field.type !== 'link' || !field.targetCollectionId
        || !created.has(field.targetCollectionId) || field.collectionId === field.targetCollectionId) continue
      const source = last.get(field.collectionId)
      if (source && 'archived' in source && source.archived) continue
      if (await this.owner(field.collectionId) === await this.owner(field.targetCollectionId)) targets.add(field.targetCollectionId)
    }
    for (const { kind, before, after, parentId } of changes) {
      if (kind !== 'record' && kind !== 'edge') continue
      if (kind === 'record' && !before && parentId && targets.has(parentId) && 'values' in after && !after.deleted) {
        const collection = last.get(parentId)
        if (collection && 'titleFieldId' in collection && !collection.archived && collection.titleFieldId) {
          const field = last.get(collection.titleFieldId)
          if (field && 'type' in field && field.type === 'text' && !field.archived && field.collectionId === parentId
            && directoryName(after.values[field.id])
            && Object.entries(after.values).every(([id, value]) => id === field.id || value == null)) continue
        }
      }
      if (undo) throw new EngineError('SCOPE_VIOLATION',
        'На Главной можно отменять только настройки этого чата. Чтобы отменить запись, нажмите «Отменить» под исходным ответом.')
      await this.requireSection(parentId ?? undefined)
    }
  }

  async collection(id: string, argument = 'collectionId') {
    if (this.sectionId !== null && await this.owner(id) !== this.sectionId) this.reject(id, argument)
  }

  async field(id: string, argument = 'fieldId') {
    const key = id.toLowerCase()
    let field = this.fieldDefinitions.get(key)
    if (!field) {
      const [row] = await this.tx.select({ field: fields, owner: collections.sectionId }).from(fields)
        .innerJoin(collections, eq(collections.id, fields.collectionId))
        .where(and(eq(fields.id, id), this.sectionId ? eq(collections.sectionId, this.sectionId) : undefined))
      if (row) {
        field = row.field
        this.fieldDefinitions.set(key, field)
        this.collectionOwners.set(field.collectionId, row.owner)
      }
    }
    if (!field) {
      if (this.sectionId !== null) this.reject(id, argument)
      return
    }
    await this.collection(field.collectionId, argument)
    if (this.sectionId && field.computed && !this.checked.has(key)) {
      if (this.checking.has(key)) throw new EngineError('VALIDATION', 'Циклическая зависимость вычисляемых столбцов.')
      this.checking.add(key)
      try {
        await this.computed(field.computed)
        this.checked.add(key)
      }
      finally { this.checking.delete(key) }
    }
    return field
  }

  async computed(definition: ComputedField) {
    if (!this.sectionId) return
    if ('op' in definition) {
      for (const { fieldId, via } of formulaFields(definition)) {
        if (via) await this.field(via, 'via')
        await this.field(fieldId)
      }
    }
    else {
      if (definition.zeroFieldId) await this.field(definition.zeroFieldId, 'zeroFieldId')
      if (definition.baseline) await this.field(definition.baseline.atFieldId, 'atFieldId')
      await this.query(computedQuery(definition))
    }
  }

  async inside(field: Pick<typeof fields.$inferSelect, 'targetCollectionId'>, inside: InsideField | null) {
    if (!this.sectionId) return
    if (field.targetCollectionId) await this.collection(field.targetCollectionId, 'targetCollectionId')
    if (inside?.groupFieldId) {
      const group = await this.field(inside.groupFieldId, 'groupFieldId')
      if (group?.targetCollectionId) await this.collection(group.targetCollectionId, 'groupFieldId')
    }
    if (inside?.orderFieldId) await this.field(inside.orderFieldId, 'orderFieldId')
  }

  async entity(kind: CatalogKind, id: string) {
    if (this.sectionId === null) return
    switch (kind) {
      case 'section':
        return this.section(id)
      case 'collection':
        return this.collection(id)
      case 'field':
        await this.field(id)
        return
      case 'option': {
        const [option] = await this.tx.select({ fieldId: options.fieldId }).from(options).where(eq(options.id, id))
        if (option) await this.field(option.fieldId)
        else this.reject(id, 'optionId')
        return
      }
      case 'relation': {
        const [relation] = await this.tx.select().from(relations).where(eq(relations.id, id))
        if (!relation) this.reject(id, 'relationId')
        await this.collection(relation.sourceCollectionId, 'relationId')
        await this.collection(relation.targetCollectionId, 'relationId')
        return relation
      }
    }
  }

  async record(collectionId: string, id: string, argument = 'recordId') {
    if (this.sectionId === null) return
    await this.collection(collectionId)
    if (this.activeRecords.get(collectionId)?.has(id.toLowerCase())) return
    const { rows } = await this.tx.execute(sql`select 1 from ${table(collectionId)} where id = ${id} limit 1`)
    if (!rows.length) this.reject(id, argument)
  }

  async widget(widget: WidgetMeta) {
    this.section(widget.sectionId)
    if (!this.sectionId) return
    for (const binding of Object.values(widget.bindings)) {
      for (const input of widgetInputs(binding)) {
        if (input.kind === 'query') await this.query(input.query)
        else {
          if (binding.kind === 'formula') await this.record(input.collectionId, input.recordId)
          else await this.collection(input.collectionId)
          if (input.fieldId) await this.field(input.fieldId)
        }
      }
    }
  }

  async changeOwner({ kind, parentId, before, after }: Change, setupRules?: ReadonlyMap<string, string>, group?: readonly Change[]): Promise<void> {
    if (kind === 'table_filter') scopeViolation()
    const change = { kind, parentId, before, after }
    if (isOptionColorChange(change) && !this.sectionId) scopeViolation()
    if (isTableLayoutChange(change)) {
      if (!this.sectionId) scopeViolation()
      await this.collection(after.id)
      const old = before && 'columns' in before ? before.columns ?? [] : []
      const next = 'columns' in after ? after.columns ?? [] : []
      const oldById = new Map(old.map((column, i) => [column.fieldId, { ...column, i }]))
      const nextById = new Map(next.map((column, i) => [column.fieldId, { ...column, i }]))
      for (const id of new Set([...oldById.keys(), ...nextById.keys()])) {
        const previous = oldById.get(id)
        const current = nextById.get(id)
        if (previous?.width !== current?.width) scopeViolation()
        if (!isDeepStrictEqual(previous, current)) await this.field(id, 'columns[].fieldId')
      }
    }
    if (kind === 'tag') {
      // Чат может отменить создание тега только вместе со своей записью.
      // При повторе отмены исходное назначение находится в снимке «до».
      const owner = group?.find(item => item.kind === 'entry' && item.parentId === parentId
        && [item.before, item.after].some(row => row && 'body' in row && row.tags?.includes(after.id)))
      if (!owner) scopeViolation()
      return this.changeOwner(owner)
    }
    if (kind === 'entry') {
      if (!('labelSectionId' in after) || (before && !('labelSectionId' in before))) scopeViolation()
      if (after.area) this.requireArea(after.area)
      if (before?.area) this.requireArea(before.area)
      this.entryLabel(after.labelSectionId)
      if (before) this.entryLabel(before.labelSectionId)
      return this.entry(after.id)
    }
    if (isHomeWidgetChange({ kind, after }) || (kind === 'section' && before && 'position' in before && 'position' in after
      && (before.position !== after.position
        || ('hiddenOnHome' in before && 'hiddenOnHome' in after && before.hiddenOnHome !== after.hiddenOnHome)))) {
      this.homeSettings()
    }
    if (kind === 'record') return this.record(parentId!, after.id)
    if (kind === 'edge') {
      const relation = await this.entity('relation', parentId!)
      if (relation && 'sourceId' in after) {
        await this.record(relation.sourceCollectionId, after.sourceId)
        await this.record(relation.targetCollectionId, after.targetId)
      }
      return
    }
    if (kind === 'chart' || kind === 'widget' || kind === 'template' || kind === 'goal') {
      const source = kind === 'template' ? widgetTemplates : kind === 'goal' ? goals : widgets
      const [row] = await this.tx.select({ sectionId: source.sectionId }).from(source).where(eq(source.id, after.id))
      if (!row) scopeViolation()
      this.section(row.sectionId)
      if (kind === 'widget') {
        for (const snapshot of [before, after]) {
          if (snapshot && 'bindings' in snapshot && Object.values(snapshot.bindings).some(binding => binding.kind === 'formula')) {
            await this.widget(snapshot)
          }
        }
      }
      return
    }
    if (kind === 'rule') {
      const [rule] = await this.tx.select({ sectionId: rules.sectionId }).from(rules).where(eq(rules.id, after.id))
      if (!rule) scopeViolation()
      if (this.sectionId === null && setupRules?.get(after.id) === rule.sectionId) return
      return this.rule(rule.sectionId)
    }
    await this.entity(kind, after.id)
    if (kind === 'field') {
      for (const snapshot of [before, after]) {
        if (snapshot && 'inside' in snapshot && snapshot.inside) await this.inside(snapshot, snapshot.inside)
      }
    }
  }

  async value(field: typeof fields.$inferSelect, value: unknown, argument = 'values') {
    if (this.sectionId === null) return
    if (field.targetCollectionId) await this.collection(field.targetCollectionId, argument)
    if (typeof value !== 'string') return
    if (field.type === 'link' && field.targetCollectionId && fieldTypes.link.schema.safeParse(value).success) {
      await this.record(field.targetCollectionId, value, argument)
    }
    if (field.type === 'choice' && fieldTypes.choice.schema.safeParse(value).success) {
      if (this.activeOptions.get(value.toLowerCase()) === field.id) return
      const [option] = await this.tx.select({ id: options.id }).from(options)
        .where(and(eq(options.id, value), eq(options.fieldId, field.id)))
      if (!option) this.reject(value, argument)
    }
  }

  private async queryField(reference: QueryField) {
    if (reference.via) {
      const link = await this.field(reference.via, 'via')
      if (link?.targetCollectionId) await this.collection(link.targetCollectionId, 'via')
    }
    return this.field(reference.fieldId)
  }

  async query(query: RowQuery): Promise<Set<string>> {
    const labelOnly = new Set<string>()
    if (this.sectionId === null) return labelOnly
    await this.collection(query.collectionId)
    const known = this.activeRecords.get(query.collectionId)
    const ids = [...new Set(query.recordIds?.map(id => id.toLowerCase()).filter(id => !known?.has(id)))]
    if (ids.length) {
      const { rows } = await this.tx.execute(sql`select id from ${table(query.collectionId)} where id = any(${sql.param(ids)}::uuid[])`)
      if (rows.length !== ids.length) {
        const found = new Set(rows.map(row => row.id))
        this.reject(ids.find(id => !found.has(id))!, 'recordIds')
      }
    }
    for (const { field: reference } of query.select) {
      const field = (await this.queryField(reference))!
      if (field.targetCollectionId && await this.owner(field.targetCollectionId) !== this.sectionId) {
        labelOnly.add(field.id)
      }
    }
    for (const { field } of query.groupBy) {
      await this.value((await this.queryField(field))!, undefined)
    }
    for (const aggregate of query.aggregates) {
      if ('field' in aggregate) await this.value((await this.queryField(aggregate.field))!, undefined)
      if ('relationId' in aggregate) await this.entity('relation', aggregate.relationId)
      if ('linkFieldId' in aggregate) await this.value((await this.field(aggregate.linkFieldId, 'linkFieldId'))!, undefined, 'linkFieldId')
    }
    for (const filter of query.filters) {
      const field = (await this.queryField(filter.field))!
      if (filter.op === 'in') {
        await this.value(field, undefined)
        for (const value of filter.value) await this.value(field, value, 'filters')
      }
      else await this.value(field, 'value' in filter ? filter.value : undefined, 'filters')
    }
    if (query.sinceLast) {
      const { dateFieldId, partitionFieldId, markerFieldId, markerValue } = query.sinceLast
      await this.value((await this.field(dateFieldId, 'dateFieldId'))!, undefined, 'dateFieldId')
      await this.value((await this.field(partitionFieldId, 'partitionFieldId'))!, undefined, 'partitionFieldId')
      await this.value((await this.field(markerFieldId, 'markerFieldId'))!, markerValue, 'markerValue')
    }
    return labelOnly
  }
}
