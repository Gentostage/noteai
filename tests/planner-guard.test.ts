import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { beforeAll, expect, it } from 'vitest'
import type { ChatScope } from '../shared/chat'
import { manualPlanSchema, type Command } from '../shared/commands'
import { querySchema } from '../shared/query'
import { widgetCommandSchema, type WidgetCommand } from '../shared/widgets'
import { listChats } from '../server/assistant/threads'
import { db } from '../server/db'
import { chats, collections, goals, widgets, widgetTemplates } from '../server/db/schema'
import {
  applyPlan, changeWidgets, describeCatalog, listCharts, listRules, listWidgets, listWidgetTemplates,
  removeChart, saveChart, undoGroup,
} from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = (scope?: ChatScope) => ({ pool, clientId: randomUUID(), source: 'Тест ежедневника', scope })
const countQuery = (collectionId: string) => querySchema.parse({ collectionId, aggregates: [{ op: 'count', key: 'total' }] })
type Cases<C extends { op: string }> = { [Op in C['op']]: Extract<C, { op: Op }> }

async function chat(sectionId: string | null): Promise<ChatScope> {
  const [row] = await db(pool).insert(chats).values({ sectionId, title: 'Тестовый чат' }).returning({ chatId: chats.id })
  return { chatId: row!.chatId, sectionId }
}

async function fixture() {
  const { planner } = await describeCatalog({ pool })
  if (!planner) throw new Error('В тестовой базе отсутствует встроенный раздел.')
  const { refs } = await applyPlan([
    { op: 'createSection', name: planner.name, ref: 'section' },
    { op: 'createSection', name: 'Походы', ref: 'other' },
    { op: 'createCollection', sectionId: '$section', name: 'Маршруты', ref: 'routes' },
    { op: 'createCollection', sectionId: '$section', name: 'Категории', ref: 'categories' },
    { op: 'addField', collectionId: '$categories', name: 'Сложность', type: 'choice', ref: 'level' },
    { op: 'addOption', fieldId: '$level', name: 'Лёгкая', ref: 'option' },
    { op: 'addField', collectionId: '$routes', name: 'Категория', type: 'link', targetCollectionId: '$categories', ref: 'link' },
    { op: 'addField', collectionId: '$categories', name: 'Маршрут', type: 'link', targetCollectionId: '$routes', ref: 'routeLink' },
    { op: 'addComputedField', collectionId: '$routes', name: 'Число категорий', ref: 'rollup', computed: {
      sourceCollectionId: '$categories', linkFieldId: '$routeLink', aggregate: 'count',
    } },
    { op: 'createRelation', sourceCollectionId: '$routes', targetCollectionId: '$categories', name: 'Категории', ref: 'relation' },
    { op: 'createRecord', collectionId: '$categories', values: { $level: '$option' }, ref: 'category' },
    { op: 'createRecord', collectionId: '$routes', values: { $link: '$category' }, ref: 'route' },
  ], context())
  const sectionId = refs.section!
  const savedGoal = await applyPlan([{ op: 'createGoal', name: 'Подборка', period: 'all', direction: 'atLeast',
    query: { collectionId: refs.categories, aggregate: 'count' }, target: '3', ref: 'goal' }], context())
  refs.goal = savedGoal.refs.goal!
  const query = countQuery(refs.routes!)
  const chart = { sectionId, query, title: 'Маршруты', type: 'table' }
  const saved = await saveChart(chart, context())
  const chartId = saved.refs.chart!
  const template = await changeWidgets([{
    op: 'saveTemplate', sectionId, widgetId: chartId, expectedVersion: 1, name: 'Шаблон маршрута',
  }], context())
  await applyPlan([{
    op: 'saveTableFilter', collectionId: refs.categories, name: 'По сложности', filter: [], groupBy: refs.level,
  }], context())
  const filterId = (await describeCatalog({ pool })).tableFilters?.[0]?.id
  if (!filterId) throw new Error('В тестовой базе отсутствует сохранённый отбор.')

  // Сымитировать старые метаданные, чтобы проверить команды по ID дочерних объектов.
  await db(pool).update(collections).set({ sectionId: planner.id }).where(eq(collections.id, refs.categories!))
  await db(pool).update(goals).set({ sectionId: planner.id }).where(eq(goals.id, refs.goal!))
  await db(pool).update(widgets).set({ sectionId: planner.id }).where(eq(widgets.id, chartId))
  await db(pool).update(widgetTemplates).set({ sectionId: planner.id }).where(eq(widgetTemplates.id, template.refs.template!))
  return {
    planner, refs, chart, chartId, template, filterId, chartGroupId: saved.groupId,
    home: await chat(null), local: await chat(sectionId), plannerChat: await chat(planner.id),
  }
}

let data: Awaited<ReturnType<typeof fixture>>
beforeAll(async () => { data = await fixture() })

const plannerDenied = { code: 'VALIDATION', message: expect.stringContaining('Структура «Ежедневника» задана приложением.') }

it('показывает встроенный раздел отдельно и соблюдает границы каталога чата', async () => {
  const { planner, refs, home, local, plannerChat } = data
  const catalog = await describeCatalog({ pool, scope: home })
  expect(catalog.planner).toEqual(planner)
  expect(catalog.sections.find(section => section.id === refs.section)).toMatchObject({ name: planner.name, builtin: null })
  expect(catalog.sections.some(section => section.id === planner.id)).toBe(false)
  expect(catalog.collections.map(collection => collection.id)).toEqual([refs.routes])
  expect(catalog.relations).toEqual([])
  expect(await describeCatalog({ pool, scope: plannerChat })).toMatchObject({ planner, sections: [], collections: [], fields: [] })
  expect(await describeCatalog({ pool, sectionId: planner.id })).toMatchObject({ planner, sections: [] })
  expect(await describeCatalog({ pool, scope: local })).not.toHaveProperty('planner')
  expect(await describeCatalog({ pool, scope: home, sectionId: local.sectionId! })).not.toHaveProperty('planner')
  await expect(describeCatalog({ pool, scope: local, sectionId: planner.id })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  expect((await listChats(pool, { sectionId: planner.id })).items).toMatchObject([{ id: plannerChat.chatId, sectionId: planner.id }])
})

it('разрешает сохранить и прочитать правило в чате ежедневника', async () => {
  const { planner, plannerChat } = data
  await applyPlan([{
    op: 'rememberRule', sectionId: planner.id, title: 'Формат', text: 'Указывать даты без сокращений.',
  }], context(plannerChat))
  expect(await listRules({ pool, scope: plannerChat })).toMatchObject([{ sectionId: planner.id, title: 'Формат', enabled: true }])
})

it('защищает встроенный раздел во всём реестре команд плана', async () => {
  const { planner, refs, filterId } = data
  const sectionId = planner.id
  const collectionId = refs.categories!
  const fieldId = refs.level!
  const recordId = refs.category!
  const relationId = refs.relation!
  const pair = { relationId, sourceId: refs.route!, targetId: recordId }
  const formula = { op: 'add', left: { op: 'field', fieldId }, right: { op: 'field', fieldId } } as const
  const cases = {
    createGoal: { op: 'createGoal', name: 'Дни', period: 'all', direction: 'atLeast',
      query: { collectionId, aggregate: 'count', filters: [] }, target: '3' },
    setGoalTarget: { op: 'setGoalTarget', goalId: refs.goal!, target: '5' },
    removeGoal: { op: 'removeGoal', goalId: refs.goal! },
    renameSection: { op: 'renameSection', sectionId, name: 'Другое название' },
    archiveSection: { op: 'archiveSection', sectionId },
    setSectionHome: { op: 'setSectionHome', sectionId, hidden: true },
    moveSection: { op: 'moveSection', sectionId, beforeId: null },
    createCollection: { op: 'createCollection', sectionId, name: 'Календарь' },
    renameCollection: { op: 'renameCollection', collectionId, name: 'Категория' },
    setTitleField: { op: 'setTitleField', collectionId, fieldId },
    setColumns: { op: 'setColumns', collectionId, expectedVersion: 1, columns: [{ fieldId }] },
    saveTableFilter: { op: 'saveTableFilter', collectionId, name: 'Подборка', filter: [], groupBy: fieldId },
    archiveTableFilter: { op: 'archiveTableFilter', filterId, expectedVersion: 1 },
    setExclusionField: { op: 'setExclusionField', collectionId, fieldId },
    setEvent: { op: 'setEvent', collectionId, event: null },
    setRollupScope: { op: 'setRollupScope', fieldId, timeline: 'current' },
    archiveCollection: { op: 'archiveCollection', collectionId },
    addField: { op: 'addField', collectionId, type: 'text', name: 'Текст' },
    addComputedField: { op: 'addComputedField', collectionId, name: 'Число маршрутов', computed: {
      sourceCollectionId: refs.routes!, linkFieldId: refs.link!, aggregate: 'count', filters: [],
    } },
    setFormula: { op: 'setFormula', fieldId, seedMarkers: true, formula },
    renameField: { op: 'renameField', fieldId, name: 'Уровень' },
    setFieldRequired: { op: 'setFieldRequired', fieldId, required: true },
    setInside: { op: 'setInside', fieldId, expectedVersion: 1, inside: {} },
    archiveField: { op: 'archiveField', fieldId },
    addOption: { op: 'addOption', fieldId, name: 'Тяжёлая' },
    renameOption: { op: 'renameOption', optionId: refs.option!, name: 'Простая' },
    archiveOption: { op: 'archiveOption', optionId: refs.option! },
    setOptionColor: { op: 'setOptionColor', optionId: refs.option!, color: 'blue', expectedVersion: 1 },
    createRelation: { op: 'createRelation', sourceCollectionId: collectionId, targetCollectionId: refs.routes!, name: 'Маршруты' },
    renameRelation: { op: 'renameRelation', relationId, name: 'Другая связь' },
    archiveRelation: { op: 'archiveRelation', relationId },
    linkRecords: { op: 'linkRecords', ...pair },
    unlinkRecords: { op: 'unlinkRecords', ...pair },
    allocate: { op: 'allocate', collectionId, sourceId: refs.route!, targets: [{ recordId }] },
    fulfill: { op: 'fulfill', collectionId, recordId },
    trackValue: { op: 'trackValue', fieldId, sourceCollectionId: refs.routes!, linkFieldId: refs.link!, operation: 'add' },
    markValue: { op: 'markValue', fieldId, recordId, value: 1 },
    asTransfer: { op: 'asTransfer', collectionId, recordId, fromFieldId: fieldId, targetId: refs.route! },
    createRecord: { op: 'createRecord', collectionId, values: {} },
    updateRecord: { op: 'updateRecord', collectionId, recordId, values: { [fieldId]: refs.option! } },
    deleteRecord: { op: 'deleteRecord', collectionId, recordId },
    convertField: { op: 'convertField', sectionId, collectionId, fieldId, type: 'text', expectedVersion: 1, revision: '0'.repeat(64) },
  } satisfies Cases<Exclude<Command, { op: 'createSection' | 'rememberRule' }>>
  for (const { shape } of manualPlanSchema.element.options) {
    const op = shape.op.value
    if (op === 'createSection' || op === 'rememberRule') continue
    await expect(applyPlan([cases[op]], context()), op).rejects.toMatchObject(plannerDenied)
  }
})

it('сохраняет позицию ежедневника при настройке Главной и отклоняет ссылки из обычных таблиц', async () => {
  const { planner, refs, home } = data
  for (const command of [
    { op: 'renameSection', sectionId: planner.id, name: 'Дневник' },
    { op: 'archiveSection', sectionId: planner.id },
    { op: 'setSectionHome', sectionId: planner.id, hidden: false },
    { op: 'moveSection', sectionId: planner.id, beforeId: refs.section },
    { op: 'moveSection', sectionId: refs.section, beforeId: planner.id },
    { op: 'createCollection', sectionId: planner.id, name: 'Месяц' },
  ]) {
    await expect(applyPlan([command], context(home)), command.op).rejects.toMatchObject(plannerDenied)
  }
  for (const command of [
    { op: 'addField', collectionId: refs.routes, name: 'Внешняя категория', type: 'link', targetCollectionId: refs.categories },
    { op: 'createRelation', sourceCollectionId: refs.routes, targetCollectionId: refs.categories, name: 'Внешняя связь' },
    { op: 'setEvent', collectionId: refs.routes, event: { labelFieldId: refs.link } },
  ]) {
    await expect(applyPlan([command], context()), command.op).rejects.toMatchObject(plannerDenied)
  }
  const moved = await applyPlan([{ op: 'moveSection', sectionId: refs.section, beforeId: null }], context(home))
  const after = await describeCatalog({ pool })
  expect(after.sections.map(section => section.id)).toEqual([refs.other, refs.section])
  expect(after.planner).toEqual(planner)
  await undoGroup(moved.groupId, context())
  expect((await describeCatalog({ pool })).planner).toEqual(planner)
})

it('защищает ежедневник во всём реестре команд виджетов и при отмене шаблона', async () => {
  const { planner, refs, chartId, chart, template, home } = data
  const target = { sectionId: planner.id, widgetId: chartId, expectedVersion: 1 }
  const create = {
    op: 'create', sectionId: planner.id, title: 'Маршруты', template: 'chart',
    bindings: { data: { kind: 'query', query: chart.query } },
  } as const
  const cases = {
    create,
    edit: { op: 'edit', ...target, title: 'Другие маршруты' },
    configure: { op: 'configure', ...target, title: 'Другие маршруты' },
    move: { op: 'move', ...target, beforeId: null },
    moveHome: { op: 'moveHome', ...target, beforeId: null },
    resizeHome: { op: 'resizeHome', ...target, size: 'full' },
    removeHome: { op: 'removeHome', ...target },
    resize: { op: 'resize', ...target, size: 'wide' },
    remove: { op: 'remove', ...target },
    pin: { op: 'pin', ...target, pinned: true },
    saveTemplate: { op: 'saveTemplate', ...target, name: 'Шаблон' },
    copy: { op: 'copy', ...target, title: 'Копия', recordId: refs.category! },
  } satisfies Cases<WidgetCommand>
  for (const { shape } of widgetCommandSchema.options) {
    const op = shape.op.value
    for (const scope of [undefined, home]) {
      await expect(changeWidgets([cases[op]], context(scope)), op).rejects.toMatchObject(plannerDenied)
    }
  }
  expect(await listWidgets({ pool, sectionId: planner.id })).toEqual([])
  expect(await listWidgetTemplates({ pool, sectionId: planner.id })).toEqual([])
  await expect(undoGroup(template.groupId, context())).rejects.toMatchObject(plannerDenied)
  await expect(changeWidgets([{ ...create, sectionId: refs.section, template: template.refs.template }], context()))
    .rejects.toMatchObject({ code: 'NOT_FOUND' })
  await expect(changeWidgets([{
    ...create, sectionId: refs.section, bindings: { data: { kind: 'query', query: countQuery(refs.categories!) } },
  }], context())).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(changeWidgets([{
    op: 'create', sectionId: refs.section, title: 'Категория', template: 'number',
    bindings: { value: { kind: 'record', collectionId: refs.categories, recordId: refs.category, fieldId: refs.level } },
  }], context())).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
})

it('защищает графики, внешние источники и вложенные связи даже при ручной настройке', async () => {
  const { planner, refs, chartId, chart, chartGroupId, home } = data
  await expect(saveChart({ ...chart, sectionId: planner.id }, context(home))).rejects.toMatchObject(plannerDenied)
  await expect(saveChart({ ...chart, chartId }, context())).rejects.toMatchObject(plannerDenied)
  await expect(removeChart({ chartId }, context())).rejects.toMatchObject(plannerDenied)
  await expect(undoGroup(chartGroupId, context())).rejects.toMatchObject(plannerDenied)
  expect((await listCharts({ pool })).some(item => item.id === chartId)).toBe(false)
  for (const query of [
    { collectionId: refs.categories },
    { collectionId: refs.routes, select: [{ key: 'level', field: { fieldId: refs.level, via: refs.link } }] },
    { collectionId: refs.routes, select: [{ key: 'count', field: { fieldId: refs.rollup } }] },
    { collectionId: refs.routes, aggregates: [{ op: 'relatedCount', key: 'total', relationId: refs.relation }] },
  ]) {
    await expect(saveChart({ ...chart, query }, context())).rejects.toMatchObject(plannerDenied)
  }
  const saved = await saveChart(chart, context())
  await expect(saveChart({ ...chart, chartId: saved.refs.chart, sectionId: planner.id }, context()))
    .rejects.toMatchObject(plannerDenied)
})
