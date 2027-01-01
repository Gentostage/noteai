import { isDeepStrictEqual } from 'node:util'
import { and, eq } from 'drizzle-orm'
import { boardColors } from '../../shared/boards'
import type { Command, RollupField } from '../../shared/commands'
import type { Tx } from '../db'
import { collections, fields, options, relations, sections } from '../db/schema'
import type { Change } from '../db/schema'
import { allocate } from './allocate'
import { fulfill } from './fulfill'
import { createGoal, changeGoal } from './goals'
import { asTransfer } from './as-transfer'
import { markValue, trackValue } from './track-value'
import { changeCatalog, checkVersion, getCollection, getCustomSection, getField, getOption, moveSection } from './catalog'
import { setFormula } from './set-formula'
import { addColumn, createRelationTable, createTable } from './ddl'
import { EngineError } from './errors'
import { inferEventRoles, mapEventIds } from './event-config'
import { allowedAggregates } from './field-types'
import { validateComputedField } from './query'
import { writeEdge, writeRecord } from './records'
import { createRule } from './rules'
import { scopeViolation, setupRuleLimit, setupRuleTextLimit, type ChatAccess } from './scope'
import { setColumns } from './table-column-settings'
import { archiveTableFilter, saveTableFilter } from './table-filters'

type Commands = { [C in Command as C['op']]: C }
export type CommandContext = {
  tx: Tx
  resolve: (id: string) => string
  bind: (ref: string, id: string) => void
  run: (command: Command) => Promise<Change>
  access?: ChatAccess
  timeZone: string
  now: Date
  planStartedAt?: string
}
type Context = CommandContext & { autoEventRoles?: boolean, createdSectionRefs?: Map<string, number> }
type Registry = { [K in keyof Commands]: (context: Context, command: Commands[K]) => Promise<Change | Change[]> }

async function resolveFilters({ tx, resolve, access }: Context, input: RollupField['filters']) {
  const filters: RollupField['filters'] = []
  for (const filter of input) {
    const field = {
      fieldId: resolve(filter.field.fieldId),
      via: filter.field.via && resolve(filter.field.via),
    }
    // Знак $ в обычной текстовой строке не обозначает ссылку на команду.
    if (filter.op === 'in' || filter.op === 'eq' || filter.op === 'ne') {
      await access?.entity('field', field.fieldId)
      const { type } = await getField(tx, field.fieldId)
      if (type === 'link' || type === 'choice') {
        const resolveValue = <T>(value: T) => typeof value === 'string' ? resolve(value) : value
        filters.push(filter.op === 'in'
          ? { ...filter, field, value: filter.value.map(resolveValue) }
          : { ...filter, field, value: resolveValue(filter.value) })
        continue
      }
    }
    filters.push({ ...filter, field })
  }
  return filters
}

async function resolveComputed(context: Context, input: RollupField): Promise<RollupField> {
  const { tx, resolve, access } = context
  const { sinceLast } = input
  const filters = await resolveFilters(context, input.filters)
  const sourceCollectionId = resolve(input.sourceCollectionId)
  await access?.collection(sourceCollectionId, 'sourceCollectionId')
  const { event } = await getCollection(tx, sourceCollectionId)
  const linkFieldId = resolve(input.linkFieldId)
  const fieldId = input.fieldId && resolve(input.fieldId)
  const both = event?.transfer?.fromFieldId === linkFieldId && event.valueFieldId === fieldId && input.aggregate === 'sum'
  return {
    sourceCollectionId, linkFieldId, fieldId,
    timeline: input.timeline ?? (event?.dateFieldId ? 'current' : undefined),
    movements: input.movements ?? (both || undefined),
    aggregate: input.aggregate,
    magnitude: input.magnitude,
    zeroFieldId: input.zeroFieldId && resolve(input.zeroFieldId),
    excludeMarked: input.excludeMarked,
    filters,
    sinceLast: sinceLast && {
      ...sinceLast,
      dateFieldId: resolve(sinceLast.dateFieldId),
      partitionFieldId: resolve(sinceLast.partitionFieldId),
      markerFieldId: resolve(sinceLast.markerFieldId),
      markerValue: typeof sinceLast.markerValue === 'string' ? resolve(sinceLast.markerValue) : sinceLast.markerValue,
    },
  }
}

async function writeWithExclusion(ctx: CommandContext, cmd: Commands['createRecord' | 'updateRecord']) {
  const { tx, resolve, access } = ctx
  const collectionId = resolve(cmd.collectionId)
  const target = cmd.op === 'updateRecord' ? { recordId: resolve(cmd.recordId), expectedVersion: cmd.expectedVersion } : {}
  const values = { ...cmd.values }
  const setup: Change[] = []
  if (cmd.excludeFromTotals !== undefined) {
    await access?.collection(collectionId)
    let { excludeFromTotalsFieldId: flag } = await getCollection(tx, collectionId)
    if (!flag && cmd.excludeFromTotals) {
      const field = await ctx.run({ op: 'addField', collectionId, type: 'boolean', name: 'Вне итогов' })
      flag = field.after.id
      setup.push(field, await ctx.run({ op: 'setExclusionField', collectionId, fieldId: flag }))
      for (const change of setup) Object.assign(change.after, { setupStep: true })
    }
    if (flag) {
      if (Object.keys(values).some(key => resolve(key) === flag)) {
        throw new EngineError('VALIDATION', 'Укажите признак исключения только один раз.', {}, 'commands[].excludeFromTotals, уже задан в values')
      }
      values[flag] = cmd.excludeFromTotals
    }
  }
  if (cmd.op === 'updateRecord' && !Object.keys(values).length) {
    throw new EngineError('VALIDATION', 'Укажите хотя бы одно изменение записи.', {}, 'commands[].values, нет изменений')
  }
  const record = await writeRecord(tx, { collectionId, ...target, values }, resolve, access)
  if (!setup.length) return record
  if (cmd.op === 'createRecord' && cmd.ref) ctx.bind(cmd.ref, record.after.id)
  return [...setup, record]
}

const registry: Registry = {
  async createGoal(context, cmd) {
    const { resolve } = context
    const { collectionId, fieldId, filters } = cmd.query
    return createGoal(context, { ...cmd, query: {
      ...cmd.query, collectionId: resolve(collectionId), fieldId: fieldId && resolve(fieldId),
      filters: await resolveFilters(context, filters),
    } })
  },
  setGoalTarget: changeGoal,
  removeGoal: changeGoal,
  trackValue, markValue, asTransfer,
  async createSection({ tx }, cmd) {
    const [section] = await tx.insert(sections).values({ name: cmd.name }).returning()
    return { kind: 'section', parentId: null, before: null, after: section! }
  },
  async rememberRule({ tx, resolve, access, createdSectionRefs }, { sectionId: ref, title, text }) {
    const sectionId = ref && resolve(ref)
    const input = { sectionId, title, text }
    if (access?.sectionId === null && ref && sectionId && createdSectionRefs?.has(ref)) {
      const count = createdSectionRefs.get(ref)!
      if (count >= setupRuleLimit || Array.from(text).length > setupRuleTextLimit) {
        throw new EngineError('VALIDATION', `При настройке нового раздела можно сохранить до ${setupRuleLimit} правил по ${setupRuleTextLimit} знаков.`,
          {}, count >= setupRuleLimit ? 'commands[], слишком много правил' : 'commands[].text, слишком длинное правило')
      }
      const change = await createRule(tx, input, access.publishedIn(sectionId))
      createdSectionRefs.set(ref, count + 1)
      return { ...change, parentId: sectionId }
    }
    return createRule(tx, input, access)
  },
  renameSection: ({ tx, resolve }, cmd) =>
    changeCatalog(tx, 'section', resolve(cmd.sectionId), { name: cmd.name }),
  archiveSection: ({ tx, resolve, access }, cmd) =>
    changeCatalog(tx, 'section', resolve(cmd.sectionId), { archived: true }, undefined, access),
  async setSectionHome({ tx, resolve }, cmd) {
    const section = await getCustomSection(tx, resolve(cmd.sectionId))
    checkVersion(section, cmd.expectedVersion)
    if (section.hiddenOnHome === cmd.hidden) return []
    return changeCatalog(tx, 'section', section.id, { hiddenOnHome: cmd.hidden })
  },
  moveSection: ({ tx, resolve }, cmd) =>
    moveSection(tx, resolve(cmd.sectionId), cmd.beforeId && resolve(cmd.beforeId), cmd.expectedVersion),

  async createCollection({ tx, resolve }, cmd) {
    const section = await getCustomSection(tx, resolve(cmd.sectionId))
    const [collection] = await tx.insert(collections).values({ sectionId: section.id, name: cmd.name }).returning()
    await createTable(tx, collection!.id)
    return { kind: 'collection', parentId: null, before: null, after: collection! }
  },
  renameCollection: ({ tx, resolve }, cmd) =>
    changeCatalog(tx, 'collection', resolve(cmd.collectionId), { name: cmd.name }, { expectedVersion: cmd.expectedVersion }),
  setTitleField: ({ tx, resolve }, cmd) =>
    changeCatalog(tx, 'collection', resolve(cmd.collectionId), { titleFieldId: cmd.fieldId ? resolve(cmd.fieldId) : null }),
  setColumns,
  saveTableFilter,
  archiveTableFilter,
  setExclusionField: ({ tx, resolve }, cmd) =>
    changeCatalog(tx, 'collection', resolve(cmd.collectionId), { excludeFromTotalsFieldId: cmd.fieldId ? resolve(cmd.fieldId) : null }),
  async setEvent({ tx, resolve, access, autoEventRoles, now, planStartedAt }, cmd) {
    const collectionId = resolve(cmd.collectionId)
    const event = cmd.event && mapEventIds(cmd.event, resolve)
    const collection = await getCollection(tx, collectionId)
    const binding = event?.obligation
    if (binding?.objectFieldId) {
      const old = collection.event?.obligation
      const same = old?.linkFieldId === binding.linkFieldId && old.objectFieldId === binding.objectFieldId
      // Дата действия живёт во времени приложения, а created_at ставит PostgreSQL.
      // Для действий без времени граница внутри дня проходит по началу плана.
      if (binding.includePast ?? (same && old.includePast)) {
        binding.includePast = true
        delete binding.start
      }
      else {
        binding.start = (same && old.start) || { at: now.toISOString(), recordedAt: planStartedAt ?? now.toISOString() }
      }
    }
    const inferredRoles = event && autoEventRoles ? await inferEventRoles(tx, collection, event) : undefined
    const change = await changeCatalog(tx, 'collection', collectionId, {
      event: inferredRoles ? { ...event, ...inferredRoles } : event,
    }, undefined, access)
    if (inferredRoles) Object.assign(change.after, { inferredRoles })
    return change
  },
  async setRollupScope({ tx, resolve, access }, cmd) {
    const field = await getField(tx, resolve(cmd.fieldId))
    if (field.computed && 'baseline' in field.computed && field.computed.baseline) {
      throw new EngineError('VALIDATION', 'У свода после отметки граница всегда по текущий момент.', {}, 'commands[].fieldId, свод после отметки')
    }
    if (!field.computed || 'op' in field.computed) {
      throw new EngineError('VALIDATION', 'Выберите свод по связанным записям.', {}, 'commands[].fieldId, нужен свод')
    }
    const collection = await getCollection(tx, field.collectionId)
    const computed = { ...field.computed, timeline: cmd.timeline, movements: cmd.movements ?? field.computed.movements }
    await validateComputedField(tx, field.collectionId, computed, access?.publishedIn(collection.sectionId))
    return changeCatalog(tx, 'field', field.id, { computed })
  },
  archiveCollection: ({ tx, resolve, access }, cmd) =>
    changeCatalog(tx, 'collection', resolve(cmd.collectionId), { archived: true }, { expectedVersion: cmd.expectedVersion }, access),

  async addField({ tx, resolve, access }, cmd) {
    const { type, name, unit } = cmd
    const collection = await getCollection(tx, resolve(cmd.collectionId))
    if ((type === 'link') !== (cmd.targetCollectionId !== undefined)) {
      throw new EngineError('VALIDATION', 'Только для поля-ссылки нужно задать targetCollectionId.', {},
        type === 'link' ? 'commands[].targetCollectionId, обязательный параметр' : 'commands[].targetCollectionId, только для ссылки')
    }
    const target = cmd.targetCollectionId && await getCollection(tx, resolve(cmd.targetCollectionId))
    if (target) access?.publishedIn(collection.sectionId).section(target.sectionId, 'targetCollectionId')
    const [field] = await tx.insert(fields).values({
      collectionId: collection.id, type, name, unit, required: cmd.required,
      targetCollectionId: target ? target.id : null, aggregates: allowedAggregates(type, cmd.aggregates),
    }).returning()
    await addColumn(tx, field!)
    return { kind: 'field', parentId: null, before: null, after: field! }
  },
  async addComputedField(context, cmd) {
    const { tx, resolve, access } = context
    const collection = await getCollection(tx, resolve(cmd.collectionId))
    const computed = await resolveComputed(context, cmd.computed)
    const { type, unit } = await validateComputedField(tx, collection.id, computed, access?.publishedIn(collection.sectionId))
    const [field] = await tx.insert(fields).values({
      collectionId: collection.id, name: cmd.name, computed, type, unit, aggregates: [],
    }).returning()
    return { kind: 'field', parentId: null, before: null, after: field! }
  },
  setFormula,
  renameField: ({ tx, resolve }, cmd) =>
    changeCatalog(tx, 'field', resolve(cmd.fieldId), { name: cmd.name }, { expectedVersion: cmd.expectedVersion }),
  async setFieldRequired({ tx, resolve }, cmd) {
    const field = await getField(tx, resolve(cmd.fieldId))
    checkVersion(field, cmd.expectedVersion)
    if (field.required === cmd.required) return []
    return changeCatalog(tx, 'field', field.id, { required: cmd.required })
  },
  async setInside({ tx, resolve, access }, cmd) {
    const field = await getField(tx, resolve(cmd.fieldId))
    const inside = cmd.inside && {
      ...(cmd.inside.groupFieldId && { groupFieldId: resolve(cmd.inside.groupFieldId) }),
      ...(cmd.inside.orderFieldId && { orderFieldId: resolve(cmd.inside.orderFieldId) }),
    }
    if (field.inside) await access?.inside(field, field.inside)
    await access?.inside(field, inside)
    checkVersion(field, cmd.expectedVersion ?? 1)
    if (field.type !== 'link') {
      throw new EngineError('VALIDATION', 'Выберите столбец-ссылку на запись.', {}, 'commands[].fieldId, нужна ссылка')
    }
    if (isDeepStrictEqual(field.inside, inside)) return []
    return changeCatalog(tx, 'field', field.id, { inside })
  },
  archiveField: ({ tx, resolve, access }, cmd) =>
    changeCatalog(tx, 'field', resolve(cmd.fieldId), { archived: true }, { expectedVersion: cmd.expectedVersion }, access),

  async addOption({ tx, resolve }, cmd) {
    const field = await getField(tx, resolve(cmd.fieldId))
    if (field.type !== 'choice') {
      throw new EngineError('VALIDATION', 'Варианты доступны только для поля выбора.', {}, 'commands[].fieldId, нужно поле выбора')
    }
    const active = cmd.color ? [] : await tx.select({ color: options.color }).from(options)
      .where(and(eq(options.fieldId, field.id), eq(options.archived, false)))
    const used = new Set(active.map(option => option.color))
    const color = cmd.color ?? boardColors.find(color => !used.has(color)) ?? boardColors[0]
    const [option] = await tx.insert(options).values({ fieldId: field.id, name: cmd.name, color }).returning()
    return { kind: 'option', parentId: null, before: null, after: option! }
  },

  renameOption: ({ tx, resolve }, cmd) =>
    changeCatalog(tx, 'option', resolve(cmd.optionId), { name: cmd.name }, { expectedVersion: cmd.expectedVersion }),
  archiveOption: ({ tx, resolve, access }, cmd) =>
    changeCatalog(tx, 'option', resolve(cmd.optionId), { archived: true }, { expectedVersion: cmd.expectedVersion }, access),
  async setOptionColor({ tx, resolve }, cmd) {
    const option = await getOption(tx, resolve(cmd.optionId))
    checkVersion(option, cmd.expectedVersion)
    if (option.color === cmd.color) return []
    return changeCatalog(tx, 'option', option.id, { color: cmd.color })
  },

  async createRelation({ tx, resolve, access }, cmd) {
    const source = await getCollection(tx, resolve(cmd.sourceCollectionId))
    const target = await getCollection(tx, resolve(cmd.targetCollectionId))
    access?.publishedIn(source.sectionId).section(target.sectionId, 'targetCollectionId')
    const [relation] = await tx.insert(relations).values({
      sourceCollectionId: source.id, targetCollectionId: target.id, name: cmd.name,
    }).returning()
    await createRelationTable(tx, relation!)
    return { kind: 'relation', parentId: null, before: null, after: relation! }
  },
  renameRelation: ({ tx, resolve }, cmd) =>
    changeCatalog(tx, 'relation', resolve(cmd.relationId), { name: cmd.name }),
  archiveRelation: ({ tx, resolve, access }, cmd) =>
    changeCatalog(tx, 'relation', resolve(cmd.relationId), { archived: true }, undefined, access),
  linkRecords: ({ tx, resolve }, cmd) =>
    writeEdge(tx, resolve(cmd.relationId), resolve(cmd.sourceId), resolve(cmd.targetId), false),
  unlinkRecords: ({ tx, resolve }, cmd) =>
    writeEdge(tx, resolve(cmd.relationId), resolve(cmd.sourceId), resolve(cmd.targetId), true),

  allocate,
  fulfill,
  createRecord: writeWithExclusion,
  updateRecord: writeWithExclusion,
  deleteRecord: ({ tx, resolve, access }, cmd) => writeRecord(tx, {
    collectionId: resolve(cmd.collectionId), recordId: resolve(cmd.recordId),
    deleted: true, expectedVersion: cmd.expectedVersion,
  }, resolve, access),
}

async function authorize(access: ChatAccess, resolve: Context['resolve'], cmd: Command) {
  switch (cmd.op) {
    case 'createGoal':
      await access.collection(resolve(cmd.query.collectionId))
      break
    case 'createSection':
      if (access.sectionId !== null) scopeViolation()
      break
    case 'setSectionHome':
    case 'moveSection':
      access.homeSettings()
      break
    case 'saveTableFilter':
    case 'archiveTableFilter':
      return scopeViolation()
    case 'setColumns':
      if (!access.sectionId || cmd.columns.some(column => column.width !== undefined)) scopeViolation()
      await access.collection(resolve(cmd.collectionId))
      break
    case 'setOptionColor':
      if (!access.sectionId) scopeViolation()
      await access.entity('option', resolve(cmd.optionId))
      break
    case 'renameSection':
    case 'archiveSection':
    case 'createCollection':
      access.section(resolve(cmd.sectionId))
      break
    case 'renameCollection':
    case 'archiveCollection':
    case 'setTitleField':
    case 'setExclusionField':
    case 'setEvent':
    case 'addField':
    case 'addComputedField':
      await access.collection(resolve(cmd.collectionId))
      if (cmd.op === 'addField' && cmd.targetCollectionId) await access.collection(resolve(cmd.targetCollectionId), 'targetCollectionId')
      if ((cmd.op === 'setTitleField' || cmd.op === 'setExclusionField') && cmd.fieldId) await access.entity('field', resolve(cmd.fieldId))
      break
    case 'trackValue':
    case 'markValue':
      await access.dataCommand(cmd, resolve)
      await access.field(resolve(cmd.fieldId))
      if (cmd.op === 'trackValue') {
        await access.collection(resolve(cmd.sourceCollectionId), 'sourceCollectionId')
        await access.field(resolve(cmd.linkFieldId), 'linkFieldId')
        if (cmd.parts?.rateFieldId) await access.field(resolve(cmd.parts.rateFieldId), 'rateFieldId')
        if (cmd.dateFieldId) await access.field(resolve(cmd.dateFieldId), 'dateFieldId')
        if (cmd.valueFieldId) await access.field(resolve(cmd.valueFieldId), 'valueFieldId')
      }
      break
    case 'allocate':
    case 'fulfill':
    case 'asTransfer':
      await access.dataCommand(cmd, resolve)
      await access.collection(resolve(cmd.collectionId))
      break
    case 'setFormula':
      if (cmd.fieldId) await access.field(resolve(cmd.fieldId))
      if (cmd.collectionId) await access.collection(resolve(cmd.collectionId))
      if (cmd.seedMarkers) await access.dataCommand(cmd, resolve)
      break
    case 'setInside':
      if (access.sectionId === null) scopeViolation()
      await access.entity('field', resolve(cmd.fieldId))
      break
    case 'renameField':
    case 'setFieldRequired':
    case 'setRollupScope':
    case 'archiveField':
    case 'addOption':
      await access.entity('field', resolve(cmd.fieldId))
      break
    case 'renameOption':
    case 'archiveOption':
      await access.entity('option', resolve(cmd.optionId))
      break
    case 'createRelation':
      await access.collection(resolve(cmd.sourceCollectionId), 'sourceCollectionId')
      await access.collection(resolve(cmd.targetCollectionId), 'targetCollectionId')
      break
    case 'renameRelation':
    case 'archiveRelation':
      await access.entity('relation', resolve(cmd.relationId))
      break
    case 'linkRecords':
    case 'unlinkRecords': {
      await access.dataCommand(cmd, resolve)
      const relation = await access.entity('relation', resolve(cmd.relationId))
      if (relation) {
        await access.record(relation.sourceCollectionId, resolve(cmd.sourceId), 'sourceId')
        await access.record(relation.targetCollectionId, resolve(cmd.targetId), 'targetId')
      }
      break
    }
    case 'createRecord':
    case 'updateRecord':
    case 'deleteRecord':
      await access.dataCommand(cmd, resolve)
      break
  }
}

export async function execute<K extends keyof Commands>(context: Context, command: Commands[K] & { op: K }) {
  if (context.access) await authorize(context.access, context.resolve, command)
  return registry[command.op](context, command)
}
