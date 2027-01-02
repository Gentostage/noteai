import { z } from 'zod'
import type { ChatScope } from '../../shared/chat'
import { removeChartSchema, saveChartSchema } from '../../shared/charts'
import { commandSchema, planSchema } from '../../shared/commands'
import { entryAreas, entryCommandsSchema, findEntriesSchema, type EntryArea } from '../../shared/planner'
import { querySchema } from '../../shared/query'
import { reminderSchema } from '../../shared/reminders'
import { upcomingSchema } from '../../shared/upcoming'
import { widgetBlocks, widgetCell, widgetPlanSchema, type WidgetView } from '../../shared/widgets'
import {
  applyPlan, calculate, changeEntries, changeWidgets, describeCatalog, EngineError, findEntries, listCharts, listGoals, listWidgets, listWidgetTemplates,
  findEntryLinks, plannerTasks, readBoard, readEntry, readHomeWidgets, readOverview, removeChart, runQuery, saveChart, undoGroup, undoMessage, upcoming, type ChangeContext,
} from '../engine'
import { parse } from '../engine/errors'
import { isAgent, type ToolScope } from '../engine/agent-access'
import type { AgentCallGap } from '../mcp/calls'
import { readIssues } from '../mcp/issues'
import { calculationSchema } from '../engine/calculate'
import { periodSummary, periodSummarySchema } from '../engine/period-summary'
import { readNotePage, readNoteSchema, saveNote, saveNoteSchema, searchNotes, searchNotesSchema } from './notes'
import { offerRule, suggestRuleSchema, type OfferRule } from './rule-suggestions'
import { smallDirectories } from './directories'
import type { ChatArea } from './prompt'
import { confirmSchema, dispatchProposal, type Forwarded } from './proposals'
import type { ToolCall, ToolSpec } from './provider'
import { formulaGuide, goalsGuide, obligationsGuide, trackingGuide } from './recipes'
import { widgetGuide } from './widget-guide'
import type { ChatPhotos } from './chat-photos'
import { previewPhotoPlan } from './photo-plans'
import { toolArguments } from './retry'
import { planReply, writeReply } from './write-reply'
import { readHelp } from './help-search'

type ToolContext = ChangeContext & {
  now: Date, scope: ToolScope, forwarded?: (parts: Forwarded[]) => void, offer?: OfferRule,
  photos?: ChatPhotos, builtin?: EntryArea, reportGap?: (gap: AgentCallGap) => void,
}

function chatScope({ scope }: ToolContext) {
  if (isAgent(scope)) throw new EngineError('SCOPE_VIOLATION', 'Команда доступна только в чате.')
  return scope
}

const commonOperations = ['trackValue', 'markValue', 'asTransfer', 'setFormula', 'setSectionHome', 'moveSection',
  'createGoal', 'setGoalTarget', 'removeGoal', 'setInside'] as const
const describedOperations = [...commonOperations, 'setColumns', 'setOptionColor'] as const
const screenOnly = new Set(['saveTableFilter', 'archiveTableFilter'])
const compactValues = z.looseObject({}).optional()
const cursor = z.int().nonnegative().optional()

export function compactCatalog(catalog: Awaited<ReturnType<typeof describeCatalog>>) {
  const { schemaVersion, sections, collections, planner, notes, boards } = catalog
  return {
    schemaVersion,
    ...(planner && { planner: { id: planner.id, name: planner.name } }),
    ...(notes && { notes: { id: notes.id, name: notes.name } }),
    ...(boards && { boards: { id: boards.id, name: boards.name } }),
    sections: sections.map(({ id, name, hiddenOnHome }) => ({ id, name, hiddenOnHome: hiddenOnHome ?? false })),
    collections: collections.map(({ id, sectionId, name, event }) => ({ id, sectionId, name, ...(event ? { event } : {}) })),
  }
}

async function catalogDetails({ sectionId }: { sectionId?: string }, ctx: ToolContext) {
  const catalog = await describeCatalog({ pool: ctx.pool, scope: ctx.scope, sectionId })
  if (!ctx.scope.sectionId && !sectionId && catalog.sections.length > 1) return compactCatalog(catalog)
  return { ...catalog, directories: await smallDirectories(ctx.pool, catalog, ctx.timeZone ?? 'UTC', ctx.scope) }
}

function widgetNumbers(widget: WidgetView) {
  const slots = new Set<string>()
  for (const block of widgetBlocks(widget.root)) {
    if (block.kind === 'list' || block.kind === 'chart' || block.kind === 'sparkline') continue
    if ('slot' in block && block.slot) slots.add(block.slot)
    if ('limit' in block) slots.add(block.limit)
  }
  const { id, sectionId, title, version, errors } = widget
  const values = Object.fromEntries([...slots].flatMap(slot => {
    const cell = widgetCell(widget, slot)
    if (!cell || errors[slot] || !['decimal', 'integer', 'money'].includes(cell.column.type)) return []
    const { type, unit } = cell.column
    return [[slot, { value: cell.value ?? null, type, unit }] as const]
  }))
  return { id, sectionId, title, version, values, errors }
}

// Убираем одинаковые определения в схеме для модели и сокращаем имена ссылок.
function shortReferences(schema: Record<string, unknown>) {
  if (!schema.definitions || typeof schema.definitions !== 'object') return schema
  const refs = new Map<string, string>()
  const keys = new Map<string, string>()
  const definitions: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(schema.definitions)) {
    const shape = JSON.stringify(value)
    const key = keys.get(shape) ?? keys.size.toString(36)
    keys.set(shape, key)
    refs.set('#/definitions/' + name, '#/definitions/' + key)
    definitions[key] = value
  }
  schema.definitions = definitions
  return JSON.parse(JSON.stringify(schema, (key, value) => {
    // Единственная ссылка внутри allOf эквивалентна самой ссылке.
    if (value?.allOf?.length === 1 && Object.keys(value).length === 1) return value.allOf[0]
    return key === '$ref' && typeof value === 'string' ? refs.get(value) ?? value : value
  })) as Record<string, unknown>
}

function tool<T>(name: string, description: string, schema: z.ZodType<T>, write: boolean,
  execute: (input: T, context: ToolContext) => Promise<unknown>, modelSchema: z.ZodType = schema) {
  const parameters = z.toJSONSchema(modelSchema, {
    io: 'input', target: 'draft-7', reused: 'ref',
    override({ jsonSchema }) {
      // Для модели достаточно формата. Сервер полностью проверяет UUID и календарные даты через Zod.
      if (jsonSchema.format === 'uuid' || jsonSchema.format === 'date') delete jsonSchema.pattern
      if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum
      if (jsonSchema.const !== undefined || (jsonSchema.enum && jsonSchema.type === 'string')) delete jsonSchema.type
      if (jsonSchema.properties && !Object.keys(jsonSchema.properties).length) delete jsonSchema.properties
      const extra = jsonSchema.additionalProperties
      if (extra && typeof extra === 'object' && !Object.keys(extra).length) delete jsonSchema.additionalProperties
    },
  })
  delete parameters.$schema
  return {
    spec: { name, description, parameters: shortReferences(parameters) },
    write,
    invoke: (input: unknown, context: ToolContext) => execute(parse(schema, input), context),
  }
}

const entrySearchModel = z.strictObject({
  area: z.enum(['planner', 'notes']).optional(), folder: z.boolean().optional(),
  query: z.string().optional(), from: z.string().optional(), to: z.string().optional(),
  state: z.enum(['open', 'done', 'note']).optional(), labelSectionId: z.string().nullable().optional(),
  parentId: z.string().nullable().optional(), list: z.enum(['all', 'quick', 'archive', 'titles']).optional(), offset: cursor,
})

const taskLists = z.enum([...entrySearchModel.shape.list.unwrap().options, 'overdue']).optional()
const overdueSearch = z.strictObject({
  list: z.literal('overdue'), area: z.literal('planner').optional(),
  query: findEntriesSchema.shape.query, tag: findEntriesSchema.shape.tag,
})

async function findOverdue({ query, tag }: z.infer<typeof overdueSearch>, ctx: ToolContext) {
  const page = await plannerTasks({ groups: { overdue: { limit: 30 } }, query: query || undefined, tag }, { ...ctx, timeZone: ctx.timeZone ?? 'UTC' })
  const group = page.groups.overdue!
  return {
    items: group.items.map(({ id, version, title, preview, path, startDate, endDate, startAt, endAt, important, tags }) => ({
      id, version, title: title || preview, path, startDate, endDate, startAt, endAt, important, tags,
    })),
    count: page.overdueCount, more: !!group.next,
    moveAll: { op: 'batch', action: 'move', overdue: page.overdue },
  }
}

function entrySearchTool(modelSchema: z.ZodType) {
  return tool('findEntries', 'folder:true папки, false записи. list:titles — цели ссылок.',
    z.union([findEntriesSchema, overdueSearch, z.strictObject({ list: z.literal('titles'), query: z.string().optional(), offset: cursor })]),
    false, (args, ctx) => args.list === 'titles' ? findEntryLinks({ query: args.query, offset: args.offset }, ctx)
      : args.list === 'overdue' ? findOverdue(args, ctx) : findEntries({ ...args, limit: Math.min(args.limit, 30) }, ctx),
    modelSchema)
}

function entryChangeTool(withBoards: boolean | 'agent', planner = true) {
  const ops = ['create', 'update', 'move', 'mark', 'delete', 'keep', 'restore', 'pin'] as const
  const boardOps = [...ops, 'shelve', 'copy'] as const
  const taskOps = planner ? ['batch'] as const : [] as const
  const details = planner
    ? ' important,addTags/removeTags:[имя]. batch: action move/complete/delete,entries:[{id,expectedVersion}],date. list=overdue→moveAll. reminder off/null авто(15m), без часа morning 9/eve накануне 18.'
    : withBoards ? '' : ' addTags/removeTags:[имя].'
  return tool('changeEntries', 'create:area,ref,title,body,parentId,labelSectionId,quick,folder. id,expectedVersion. update:append,replace:{from,to},linkTo или поля. move:parentId(null корень),beforeId. mark:done. pin:pinned. keep бессрочно,restore из архива.' + details,
    z.strictObject({ commands: entryCommandsSchema, photos: z.literal(true).optional() }), true, async ({ commands, photos }, ctx) => {
      if (!photos && !ctx.photos?.sourceId) return changeEntries(commands, ctx)
      if (!photos || !ctx.photos) throw new EngineError('VALIDATION', 'Для прикрепления фото укажите photos:true. Другие изменения попросите отдельно.')
      const first = commands[0]
      if (first?.op === 'create') first.area ??= ctx.builtin ?? 'notes'
      return ctx.photos.attach(commands, ctx)
    },
    z.strictObject({ reply: writeReply.optional(), photos: z.literal(true).optional(), commands: z.array(z.looseObject({
      op: z.enum(withBoards === 'agent'
        ? [...boardOps, ...taskOps, 'archiveQuick', 'updateTag', 'deleteTag', 'moveToBoard', 'sortColumn', 'shelveColumn']
        : withBoards ? [...boardOps, ...taskOps] : [...ops, 'copy', ...taskOps]),
      pinned: z.boolean().optional(),
      ...((planner || withBoards) && { reminder: reminderSchema.nullable().optional() }),
    })) }))
}

function applyPlanTool(withColumns: boolean) {
  return tool('applyPlan', 'Настройки и записи атомарно. reply.show: до 3 вычисляемых значений, recordId допускает $ref.',
    z.strictObject({ commands: planSchema, expectedSchemaVersion: z.int().nonnegative().optional() }), true,
    async ({ commands, expectedSchemaVersion }, ctx) => {
      if (ctx.photos?.sourceId) {
        if (!ctx.messageId) throw new EngineError('VALIDATION', 'Не найдено сообщение с фото.')
        ctx.photos.draft = undefined
        const draft = await previewPhotoPlan(commands, ctx.photos.sourceId, { ...ctx, scope: chatScope(ctx), messageId: ctx.messageId, expectedSchemaVersion })
        ctx.photos.draft = draft
        return { needsConfirmation: true, details: draft.details }
      }
      const result = await applyPlan(commands, { ...ctx, expectedSchemaVersion, buildOverview: true })
      if (!result.formulaChanges) return result
      // Полная сверка живёт в журнале. Большая таблица не должна занять весь контекст.
      return { ...result, formulaChanges: result.formulaChanges.map(({ rows, ...field }) => {
        const changed = rows.filter(row => row.changed)
        return { ...field, total: rows.length, changed: changed.length, rows: (changed.length ? changed : rows).slice(0, 20) }
      }) }
    },
    z.strictObject({
      reply: planReply.optional(),
      // Подробности сложных действий даны в инструкциях и readRecipe. Сервер валидирует полный planSchema.
      commands: z.array(z.union([
        ...commandSchema.options.filter(({ shape }) => !screenOnly.has(shape.op.value)
          && !describedOperations.some(op => op === shape.op.value)).map((command) => {
          const { shape } = command
          // Дополнительные параметры окна таблицы не раздувают схемы прежних команд чата.
          if ('expectedVersion' in shape && /^(rename|archive)/.test(shape.op.value)) {
            const { expectedVersion: _version, ...model } = shape
            return z.strictObject(model)
          }
          if ('color' in shape) {
            const { color: _color, ...model } = shape
            return z.strictObject(model)
          }
          if ('event' in shape) {
            const { inferRoles: _inferRoles, ...model } = shape
            return z.strictObject({ ...model, event: z.looseObject({}).nullable() })
          }
          if ('targets' in shape) {
            const target = shape.targets.element.shape
            return z.strictObject({ ...shape, targets: z.array(z.strictObject({ ...target, values: compactValues })).min(1) })
          }
          if ('remainderValues' in shape) {
            return z.strictObject({ ...shape, date: z.string().optional(), values: compactValues, remainderValues: compactValues })
          }
          return command
        }),
        z.looseObject({ op: z.enum(withColumns ? describedOperations : commonOperations) }),
      ])).min(1),
      expectedSchemaVersion: z.int().nonnegative().optional(),
    }))
}

const tools = [
  tool('readHelp', 'О функциях NoteAI. Кратко с targets. Нет — скажи, дай обход. «Намечено» без обещаний.',
    z.strictObject({ query: z.string().trim().min(1).max(300) }), false, async ({ query }) => readHelp(query),
    z.strictObject({ query: z.string() })),
  entrySearchTool(entrySearchModel.extend({ area: z.enum(entryAreas).optional(), tag: z.string().optional(), list: taskLists })),
  tool('readEntry', 'Запись, путь, дети. Продолжение по nextOffset и nextChildOffset.',
    z.strictObject({ id: z.uuid(), offset: cursor, childOffset: cursor }), false, async ({ id, offset = 0, childOffset = 0 }, ctx) => {
      const { entry, path, children, related } = await readEntry(id, ctx)
      const body = Array.from(entry.body)
      return {
        entry: { ...entry, body: body.slice(offset, offset + 8000).join('') }, path,
        children: children.slice(childOffset, childOffset + 20),
        ...(related && { related }),
        ...(body.length > offset + 8000 && { nextOffset: offset + 8000 }),
        ...(children.length > childOffset + 20 && { nextChildOffset: childOffset + 20 }),
      }
    }),
  entryChangeTool(true),
  tool('readRecipe', 'Справка о командах.',
    z.strictObject({ mechanics: z.enum(['tracking', 'obligations', 'formula', 'goals']) }), false,
    async ({ mechanics }, ctx) => mechanics === 'goals'
      ? { mechanics, guide: goalsGuide, goals: await listGoals(ctx) }
      : { mechanics, guide: { tracking: trackingGuide, obligations: obligationsGuide, formula: formulaGuide }[mechanics] }),
  tool('calculate', 'Десятичные строки, результат в value. subtract = left минус right. scale округляет до N знаков.',
    calculationSchema, false, calculate),
  tool('searchNotes', 'Поиск в памяти. sectionId:null — общая.', searchNotesSchema, false, searchNotes),
  tool('readNote', 'Текст по id. Продолжение с offset=nextOffset.', readNoteSchema, false, readNotePage),
  tool('saveNote', 'Память, одна запись. Новая: title, text. Правка: id, expectedVersion. remove удаляет. После saved:true не повторяй.', saveNoteSchema, true, saveNote,
    saveNoteSchema.extend({ reply: writeReply.optional() })),
  tool('suggestRule', 'Предложить запись в памяти. sectionId:null — общая.', suggestRuleSchema, false,
    (input, ctx) => offerRule(input, { ...ctx, scope: chatScope(ctx) })),
  tool('describeCatalog', 'Каталог и справочники. На Главной укажи sectionId.',
    z.strictObject({ sectionId: z.uuid().toLowerCase().optional() }), false, catalogDetails),
  tool('runQuery', 'Строки, итоги. via — ID ссылки. movements:true — обе стороны суммы или детализации по fromFieldId.',
    querySchema, false, runQuery),
  tool('upcoming', 'Сроки и остатки в «Ближайшем».', upcomingSchema, false,
    (input, ctx) => upcoming(input, { ...ctx, timeZone: ctx.timeZone ?? 'UTC' })),
  tool('periodSummary', '«Как прошла неделя» — previous:true. on — дата периода. При sign сравни + и − отдельно. Кратко с датами, строки покажет экран.',
    periodSummarySchema, false, periodSummary),
  applyPlanTool(true),
  tool('describeWidgets', 'Виджеты и команды. values:true — текущие числа. На Главной для чисел нужен sectionId, без него — видимые карточки.',
    z.strictObject({ sectionId: z.uuid().toLowerCase().optional(), values: z.boolean().optional() }), false, async (input, ctx) => {
      const sectionId = input.sectionId ?? ctx.scope.sectionId
      if (input.values) {
        if (!sectionId) throw new EngineError('VALIDATION', 'Укажите раздел, чтобы прочитать текущие числа карточек.', {}, 'sectionId, нужен для values')
        const { items } = await readOverview({ ...ctx, sectionId })
        return { widgets: items.map(widgetNumbers) }
      }
      if (!sectionId) {
        const widgets = await readHomeWidgets(ctx)
        return { guide: widgetGuide, widgets: widgets.map(({ id, sectionId, title, version, pinned, homeSize }) => ({
          id, sectionId, title, version, pinned, ...(homeSize && { homeSize }),
        })) }
      }
      const request = { ...ctx, sectionId }
      const [widgets, templates] = isAgent(ctx.scope)
        ? [await listWidgets(request), await listWidgetTemplates(request)]
        : await Promise.all([listWidgets(request), listWidgetTemplates(request)])
      return { guide: widgetGuide, widgets, templates }
    }),
  tool('changeWidgets', 'Обзор или Главная. Команды из describeWidgets.',
    z.strictObject({ commands: widgetPlanSchema }), true, ({ commands }, ctx) => changeWidgets(commands, ctx),
    z.strictObject({ commands: z.array(z.record(z.string(), z.unknown())) })),
  tool('confirmProposal', 'По явному согласию на Главной отправить предыдущее предложение из proposalId.',
    confirmSchema, false, async ({ proposalId }, ctx) => {
      if (!ctx.messageId) throw new EngineError('CONFLICT', 'Подтверждение возможно только в новом сообщении.')
      const { forwarded, sent, failed } = await dispatchProposal(ctx.pool, proposalId, { scope: chatScope(ctx), messageId: ctx.messageId })
      ctx.forwarded?.(forwarded)
      return { sent, failed }
    }),
  tool('undo', 'Отмена сообщения в этом чате. По умолчанию последнее.',
    z.strictObject({ messageId: z.uuid().optional() }), true, ({ messageId }, ctx) => undoMessage(messageId, ctx)),
  tool('listCharts', 'Список графиков.', z.strictObject({}), false, (_, ctx) => listCharts(ctx)),
  tool('saveChart', 'График. Для правки — chartId и новая конфигурация целиком.',
    saveChartSchema, true, saveChart, saveChartSchema.extend({
      query: z.record(z.string(), z.unknown()).describe('Полные аргументы runQuery.'),
    })),
  tool('removeChart', 'Убрать график.', removeChartSchema, true, removeChart),
]

export const specs: ToolSpec[] = tools.map(t => t.spec)
// Новый инструмент чата сам по себе не становится доступен внешним клиентам.
const sharedTools = new Set([
  'readHelp', 'findEntries', 'readEntry', 'readRecipe', 'calculate', 'searchNotes', 'readNote',
  'describeCatalog', 'runQuery', 'upcoming', 'periodSummary', 'describeWidgets', 'listCharts',
  'applyPlan', 'changeWidgets', 'saveNote', 'saveChart', 'removeChart',
])
const gapText = z.string().trim().min(1).refine(text => Array.from(text).length <= 500 && !text.includes('\0'),
  'Напишите от 1 до 500 знаков.')
export const agentTools = [
  ...tools.filter(tool => sharedTools.has(tool.spec.name)),
  entryChangeTool('agent'),
  tool('readBoard', 'Теги с версиями, колонки и число карточек. Для самих карточек — findEntries.',
    z.strictObject({ id: z.uuid() }), false, async ({ id }, ctx) => {
      const { title, version, tags, columns, archive } = await readBoard(id, ctx)
      const shelved = Map.groupBy(archive, card => card.parentId)
      return {
        id, title, version, tags,
        columns: columns.map(({ cards, ...column }) => ({
          ...column, cardCount: cards.length, shelvedCount: shelved.get(column.id)?.length ?? 0,
        })),
      }
    }),
  tool('undo', 'Отменить свою группу изменений.', z.strictObject({ groupId: z.uuid() }), true,
    ({ groupId }, ctx) => undoGroup(groupId, ctx)),
  tool('reportGap', 'Не хватило команды. Что хотели сделать и как обошли, до 500 знаков каждое. Без секретов.',
    z.strictObject({ wanted: gapText, workaround: gapText }), false, async (gap, ctx) => {
      if (!ctx.reportGap) throw new EngineError('SCOPE_VIOLATION', 'Команда доступна агенту.')
      ctx.reportGap(gap)
      return { reported: true }
    }),
  tool('readIssues', 'Узкие места за 30 дней. Продолжение по nextOffset.',
    z.strictObject({ offset: cursor }), false, ({ offset }, ctx) => readIssues(ctx.pool, offset)),
]

const entrySearchSpec = entrySearchTool(entrySearchModel.extend({ tag: z.string().optional(), list: taskLists })).spec
const entryChangeSpec = entryChangeTool(false).spec
const withoutBoards = specs.map(tool => tool.name === 'findEntries' ? entrySearchSpec : tool.name === 'changeEntries' ? entryChangeSpec : tool)
const plannerNames = new Set([
  'findEntries', 'readEntry', 'changeEntries', 'periodSummary', 'undo', 'searchNotes', 'readNote', 'saveNote', 'suggestRule', 'readHelp',
])
const plannerSpecs = withoutBoards.filter(tool => plannerNames.has(tool.name))
const noteSpecs = plannerSpecs.filter(tool => tool.name !== 'periodSummary').map(tool =>
  tool.name === 'findEntries' ? entrySearchTool(entrySearchModel.extend({ tag: z.string().optional() })).spec
    : tool.name === 'changeEntries' ? entryChangeTool(false, false).spec : tool)
export const areaSpecs: Record<ChatArea, ToolSpec[]> = {
  home: specs.map(tool => tool.name === 'applyPlan' ? applyPlanTool(false).spec : tool),
  // Предложения пересылки бывают только на Главной.
  section: withoutBoards.filter(tool => tool.name !== 'confirmProposal'),
  planner: plannerSpecs,
  notes: noteSpecs,
  boards: specs.filter(tool => plannerNames.has(tool.name) && tool.name !== 'periodSummary').map(tool =>
    tool.name === 'findEntries' ? entrySearchTool(entrySearchModel.extend({ area: z.enum(entryAreas).optional(), tag: z.string().optional() })).spec
      : tool.name === 'changeEntries' ? entryChangeTool(true, false).spec : tool),
}

const viewPhotosSchema = z.strictObject({ messageId: z.uuid().toLowerCase().optional() })
export const viewPhotosSpec: ToolSpec = {
  name: 'viewPhotos', description: 'Прежние фото этого чата, по умолчанию последние.',
  parameters: { type: 'object', properties: { messageId: { type: 'string' } }, additionalProperties: false },
}

export function isWriteTool(name: string): boolean {
  return tools.some(tool => tool.spec.name === name && tool.write)
}

export async function callTool(call: ToolCall, context: ToolContext & { scope: ChatScope }) {
  const entry = tools.find(t => t.spec.name === call.name)
  if (context.photos?.sourceId && ((entry?.write && !['applyPlan', 'changeEntries'].includes(call.name))
    || call.name === 'confirmProposal' || call.name === 'suggestRule')) {
    throw new EngineError('VALIDATION', 'В сообщении с фото доступна только карточка записи и прикрепление фото по просьбе пользователя.')
  }
  let input
  try {
    input = toolArguments(call)
  }
  catch {
    throw new EngineError('VALIDATION', 'Аргументы инструмента должны быть объектом JSON.')
  }
  const { args, reply } = input
  if (call.name === viewPhotosSpec.name) {
    if (!context.photos) throw new EngineError('VALIDATION', 'В этом чате нет фото.')
    const photos = await context.photos.view(parse(viewPhotosSchema, args).messageId)
    return { result: { count: photos?.length ?? 0 }, changed: false, photos }
  }
  if (!entry) throw new EngineError('VALIDATION', 'Неизвестный инструмент.')
  const result = await entry.invoke(args, context)
  const unchanged = result && typeof result === 'object' && ('needsConfirmation' in result || ('groupId' in result && result.groupId === ''))
  const changed = entry.write && !unchanged
  if (changed && reply !== undefined) {
    const draft = (call.name === 'applyPlan' ? planReply : writeReply).safeParse(reply)
    if (draft.success) return { result, changed, reply: draft.data }
  }
  return { result, changed }
}
