import { and, eq, inArray, sql } from 'drizzle-orm'
import {
  orderWidgetsForHome, widgetBlocks, widgetDefinitionSchema, widgetInputs, widgetLimits, widgetsForHome,
  type WidgetCommand, type WidgetMeta, type WidgetPlan,
} from '../../shared/widgets'
import type { Tx } from '../db'
import { collections, fields, widgets, widgetTemplates, type Change, type Widget } from '../db/schema'
import { checkVersion, getCustomSection, getSection } from './catalog'
import { asWidget, chartMeta, validateChart } from './charts'
import { EngineError, parse } from './errors'
import { queryCalendar } from './query/filters'
import { isHomeWidgetChange, type ChatAccess } from './scope'
import { resolveWidgetData } from './widget-data'
import { copyBindings, createDefinition, editDefinition, invalid, isBuiltIn } from './widget-layout'
import { validateWidgetRecords, widgetRecordReferences } from './widget-records'
import { configureWidget } from './widget-settings'
import { suggestWidgets } from './widget-suggestions'
import { publicWidget, sectionOverview, sectionWidgets, visibleWidgets } from './widget-views'

function changed(before: Widget | null, after: Widget, materialization = false): Change {
  const snapshot = materialization ? { ...after, overviewMaterialization: true } : after
  return { kind: 'widget', parentId: null, before, after: snapshot }
}

function changedHome(before: Widget, after: Widget, action: { homeOrder: true, setupStep?: true } | { homeResize: true } | { homeRemoval: string }) {
  return changed(before, { ...after, ...action })
}

export function isOverviewMaterialization({ kind, after }: Change) {
  return kind === 'widget' && 'overviewMaterialization' in after && after.overviewMaterialization === true
}

function notFound(access: ChatAccess | undefined, id: string, argument = 'widgetId'): never {
  if (access?.sectionId) access.reject(id, argument)
  throw new EngineError('NOT_FOUND', 'Виджет или шаблон не найден в этом разделе. Обновите обзор.')
}

async function insertSuggestions(tx: Tx, items: WidgetMeta[], previous: Widget[], changes: Change[], materialization = false) {
  if (!items.length) return []
  const rows = items.map(({ automatic: _automatic, ...row }) => ({ ...row, version: 1 }))
  // После отмены первой настройки строка с тем же устойчивым ID может
  // оставаться в архиве. Содержание этого ID определяется самой подборкой.
  const stored = await tx.insert(widgets).values(rows).onConflictDoUpdate({
    target: widgets.id, set: { archived: false, dismissed: false, version: sql`${widgets.version} + 1` },
    setWhere: eq(widgets.archived, true),
  }).returning()
  const byId = new Map(previous.map(row => [row.id, row]))
  for (const row of stored) changes.push(changed(byId.get(row.id) ?? null, row, materialization))
  return stored.toSorted((a, b) => a.position - b.position)
}

// В начальном плане агента обзор следует за структурой. Обратный порядок
// при отмене освобождает зависимости перед удалением столбцов.
export async function setupOverview(tx: Tx, changes: Change[], timeZone: string, buildOverview: boolean, access?: ChatAccess) {
  const initial = new Set(changes.flatMap(c =>
    buildOverview && c.kind === 'collection' && !c.before && 'titleFieldId' in c.after ? [c.after.sectionId] : []))
  const sectionIds = new Set(initial)
  const added = changes.filter(c => c.kind === 'record' && !c.before)
  // Для нового владельца свода с отметкой нужен свой виджет и при ручном
  // вводе. Обычная операция в исходной таблице только меняет значения.
  if (added.length) {
    const ids = [...new Set(added.map(c => c.parentId!))]
    const owners = await tx.select({ section: collections.sectionId }).from(fields)
      .innerJoin(collections, eq(collections.id, fields.collectionId))
      .where(and(inArray(fields.collectionId, ids), eq(fields.archived, false),
        sql`${fields.computed} ? 'sinceLast'`))
    for (const owner of owners) sectionIds.add(owner.section)
  }
  if (!sectionIds.size) return
  const calendar = queryCalendar(timeZone, new Date())
  for (const id of sectionIds) {
    if ((await getSection(tx, id, true)).builtin) continue
    const rows = await sectionWidgets(tx, id)
    const active = new Set(rows.filter(row => !row.archived).map(row => row.id))
    if (!active.size && (!initial.has(id) || rows.some(row => row.dismissed))) continue
    const defaults = await suggestWidgets(tx, id, calendar, access)
    if (!active.size) {
      await insertSuggestions(tx, defaults, rows, changes)
      continue
    }
    // У самостоятельно собранного обзора может быть совсем другой состав.
    // Дополняем только оставшуюся стартовую подборку, без перестановки и закрепления.
    if (!defaults.some(item => active.has(item.id))) continue
    const fresh = new Set(added.map(c => c.after.id))
    let position = rows.at(-1)!.position
    const extra = defaults.filter(({ bindings }) => bindings.value?.kind === 'record' && fresh.has(bindings.value.recordId))
      .map(item => ({ ...item, position: ++position }))
    await insertSuggestions(tx, extra, rows, changes)
  }
}

async function update(tx: Tx, before: Widget, patch: Partial<Widget>, validationPath?: 'commands[].patches' | 'commands[].size') {
  const homeSize = patch.homeSize === undefined ? before.homeSize : patch.homeSize
  if (homeSize && widgetBlocks(patch.root ?? before.root).length > widgetLimits[homeSize]) {
    invalid('Виджет не помещается на Главной. Увеличьте его ширину или уберите лишние блоки.',
      validationPath && `${validationPath}, слишком много блоков для ширины на Главной`)
  }
  const [after] = await tx.update(widgets).set({ ...patch, version: before.version + 1 })
    .where(eq(widgets.id, before.id)).returning()
  return after!
}

async function reorder(tx: Tx, rows: Widget[], source: Widget, beforeId: string | null, changes: Change[], access?: ChatAccess) {
  const order = rows.filter(row => row.id !== source.id)
  const index = beforeId ? order.findIndex(row => row.id === beforeId) : order.length
  if (index < 0) notFound(access, beforeId!, 'beforeId')
  order.splice(index, 0, source)
  // Переставляем существующие позиции, в том числе старые с пропусками после миграции.
  const positions = new Map(order.map((row, i) => [row.id, rows[i]!.position]))
  const moved = rows.filter(row => row.position !== positions.get(row.id))
  if (!moved.length) invalid('Виджет уже находится на этом месте.', 'commands[].beforeId, порядок не изменился')
  const pairs = moved.map(row => sql`(${row.id}::uuid, ${positions.get(row.id)}::int)`)
  await tx.execute(sql`update ${widgets} w set position = p.pos, version = w.version + 1
    from (values ${sql.join(pairs, sql`, `)}) p(id, pos) where w.id = p.id`)
  for (const before of moved) {
    changes.push(changed(before, { ...before, position: positions.get(before.id)!, version: before.version + 1 }))
  }
}

async function reorderHome(tx: Tx, rows: Widget[], source: Widget, beforeId: string | null, changes: Change[]) {
  const order = orderWidgetsForHome(rows)
  const pinned = order.filter(row => row.pinned)
  if (pinned.length && !source.pinned) {
    invalid('Закрепите виджет, чтобы переместить его на Главной.', 'commands[].widgetId, виджет не закреплён на Главной')
  }
  if (beforeId === source.id) invalid('Виджет уже находится на этом месте.', 'commands[].beforeId, выбран перемещаемый виджет')
  const target = (pinned.length ? pinned : order).filter(row => row.id !== source.id)
  // Без закреплений конец видимой группы означает вторую карточку.
  const end = pinned.length ? target.length : Math.min(target.length, 1)
  const index = beforeId ? target.findIndex(row => row.id === beforeId) : end
  if (index < 0) throw new EngineError('NOT_FOUND', 'Укажите доступный виджет этого раздела на Главной.', { beforeId })
  target.splice(index, 0, source)
  let next = 0
  const reordered = pinned.length ? order.map(row => row.pinned ? target[next++]! : row) : target
  if (order.every((row, i) => row.id === reordered[i]!.id)) {
    invalid('Виджет уже находится на этом месте.', 'commands[].beforeId, порядок не изменился')
  }
  // После настройки Главная сохраняет свой порядок при перестановках в обзоре раздела.
  const moved = reordered.flatMap((before, i) => {
    const homePosition = i + 1
    if (before.homePosition === homePosition && before.id !== source.id) return []
    return [{ before, after: { ...before, homePosition, version: before.version + 1 } }]
  })
  const pairs = moved.map(({ after }) => sql`(${after.id}::uuid, ${after.homePosition}::int)`)
  await tx.execute(sql`update ${widgets} w set home_position = p.pos, version = w.version + 1
    from (values ${sql.join(pairs, sql`, `)}) p(id, pos) where w.id = p.id`)
  for (const { before, after } of moved) {
    changes.push(changedHome(before, after, { homeOrder: true, ...(before.id !== source.id && { setupStep: true }) }))
  }
}

async function removeHome(tx: Tx, rows: Widget[], source: Widget) {
  const visible = widgetsForHome(rows)
  if (!visible.some(row => row.id === source.id)) invalid('Виджет уже убран с Главной.', 'commands[].widgetId, виджет уже убран с Главной')
  if (visible.length === 1) {
    invalid('Последнюю карточку раздела нельзя убрать с Главной.', 'commands[].widgetId, это последний видимый виджет раздела')
  }
  // Без закреплений видны ровно две карточки. Закрепляем оставшуюся, чтобы подборка не вернула убранную.
  const before = source.pinned ? source : visible.find(row => row.id !== source.id)!
  const after = await update(tx, before, { pinned: !source.pinned })
  return changedHome(before, after, { homeRemoval: source.title })
}

async function templateFor(tx: Tx, sectionId: string, template?: string, access?: ChatAccess) {
  if (!template || isBuiltIn(template)) return
  const [saved] = await tx.select().from(widgetTemplates).where(and(eq(widgetTemplates.id, template),
    eq(widgetTemplates.sectionId, sectionId), eq(widgetTemplates.archived, false)))
  return saved ?? notFound(access, template, 'template')
}

async function saveTemplate(tx: Tx, { sectionId, root, style }: WidgetMeta, name: string) {
  const [saved] = await tx.insert(widgetTemplates).values({ sectionId, name, root, style }).returning()
  return { kind: 'template', parentId: null, before: null, after: saved! } satisfies Change
}

async function edit(tx: Tx, row: Widget, command: Extract<WidgetCommand, { op: 'edit' | 'resize' | 'remove' | 'pin' }>) {
  switch (command.op) {
    case 'remove': return update(tx, row, { archived: true, dismissed: true, pinned: false })
    case 'pin': {
      if (row.pinned === command.pinned) {
        invalid(command.pinned ? 'Виджет уже закреплён.' : 'Виджет уже откреплён.', 'commands[].pinned, закрепление не изменилось')
      }
      return update(tx, row, { pinned: command.pinned })
    }
    case 'resize': {
      if (row.style.size === command.size) invalid('У виджета уже такой размер.', 'commands[].size, размер не изменился')
      const { root, bindings, style } = row
      return update(tx, row, parse(widgetDefinitionSchema, { root, bindings, style: { ...style, size: command.size } }))
    }
    case 'edit':
      return update(tx, row, { title: command.title ?? row.title, ...editDefinition(row, command) },
        command.patches?.length ? 'commands[].patches' : undefined)
  }
}

function validateFormulaQueries(tx: Tx, items: WidgetMeta[]) {
  const inputs = items.flatMap(item => Object.values(item.bindings)
    .filter(binding => binding.kind === 'formula')
    .flatMap(widgetInputs)
    .filter(input => input.kind === 'query'))
  return validateWidgetRecords(tx, widgetRecordReferences(inputs))
}

export async function writeWidgets(tx: Tx, commands: WidgetPlan, timeZone: string, access?: ChatAccess, now = new Date()) {
  const calendar = queryCalendar(timeZone, now)
  const changes: Change[] = []
  const refs: Record<string, string> = {}
  const validate: WidgetMeta[] = []
  const materialized = new Set<string>()
  for (const command of commands) {
    const { sectionId } = command
    if (command.op === 'moveHome' || command.op === 'resizeHome' || command.op === 'removeHome') access?.homeSettings()
    access?.section(sectionId)
    await getCustomSection(tx, sectionId)
    const all = await sectionWidgets(tx, sectionId)
    let rows = all.filter(row => !row.archived)
    async function add(title: string, definition: Pick<Widget, 'root' | 'style' | 'bindings'>) {
      const [row] = await tx.insert(widgets).values({
        sectionId, title, ...definition, position: Math.max(all.at(-1)?.position ?? 0, rows.at(-1)?.position ?? 0) + 1,
      }).returning()
      refs.widget = row!.id
      changes.push(changed(null, row!))
      validate.push(publicWidget(row!))
    }
    if (command.op === 'create') {
      const template = await templateFor(tx, sectionId, command.template, access)
      await add(command.title, createDefinition(command, template))
      continue
    }

    const { widgetId, expectedVersion } = command
    let current = rows.find(row => row.id === widgetId)
    if (!current && !rows.length && expectedVersion === 0) {
      const suggestions = await sectionOverview(tx, sectionId, calendar, access, all)
      const selected = suggestions.find(item => item.id === widgetId)
      if (!selected) notFound(access, widgetId)
      if (command.op === 'saveTemplate') {
        const change = await saveTemplate(tx, selected, command.name)
        changes.push(change)
        refs.template = change.after.id
        continue
      }
      // Храним исходную раскладку для отмены. В ленте это не отдельное действие.
      rows = await insertSuggestions(tx, suggestions, all, changes, true)
      for (const row of rows) materialized.add(row.id)
      current = rows.find(row => row.id === widgetId)
    }
    if (!current) notFound(access, widgetId)
    if (!materialized.delete(current.id) || expectedVersion !== 0) checkVersion(current, expectedVersion)
    if (access?.sectionId) await access.widget(current)
    refs.widget = current.id
    if (command.op === 'saveTemplate') {
      const change = await saveTemplate(tx, current, command.name)
      changes.push(change)
      refs.template = change.after.id
    }
    else if (command.op === 'copy') {
      await add(command.title, {
        root: current.root, style: current.style, bindings: copyBindings(current.bindings, command.recordId),
      })
    }
    else if (command.op === 'move') {
      await reorder(tx, await visibleWidgets(rows, access), current, command.beforeId, changes, access)
    }
    else if (command.op === 'moveHome') {
      await reorderHome(tx, rows, current, command.beforeId, changes)
    }
    else if (command.op === 'resizeHome') {
      if (current.homeSize === command.size) {
        invalid('У виджета уже такая ширина на Главной.', 'commands[].size, ширина на Главной не изменилась')
      }
      const after = await update(tx, current, { homeSize: command.size }, 'commands[].size')
      changes.push(changedHome(current, after, { homeResize: true }))
    }
    else if (command.op === 'removeHome') {
      changes.push(await removeHome(tx, rows, current))
    }
    else {
      const after = command.op === 'configure'
        ? await update(tx, current, await configureWidget(tx, current, command, access))
        : await edit(tx, current, command)
      changes.push(changed(current, after))
      if (command.op === 'edit' || command.op === 'resize'
        || (command.op === 'configure' && (command.fieldId !== undefined || command.method || command.period || command.view || command.comparison))) {
        validate.push(publicWidget(after))
      }
    }
  }
  await resolveWidgetData(tx, validate, calendar, access, true)
  await validateFormulaQueries(tx, validate)
  return { changes, refs }
}

export async function restoreWidget(
  tx: Tx, change: Change, timeZone: string, expectedVersion?: number, access?: ChatAccess, now = new Date(),
): Promise<Change> {
  const { kind, before, after } = change
  if (kind === 'template') {
    const [current] = await tx.select().from(widgetTemplates).where(eq(widgetTemplates.id, after.id))
    if (!current) notFound(access, after.id, 'template')
    await getCustomSection(tx, current.sectionId, true)
    checkVersion(current, expectedVersion)
    const [saved] = await tx.update(widgetTemplates).set({ archived: true, version: current.version + 1 })
      .where(eq(widgetTemplates.id, after.id)).returning()
    return { kind, parentId: null, before: current, after: saved! }
  }
  const [current] = await tx.select().from(widgets).where(eq(widgets.id, after.id))
  if (!current) notFound(access, after.id)
  await access?.widget(current)
  await getCustomSection(tx, current.sectionId, true)
  checkVersion(current, expectedVersion)
  const previous = before && 'query' in before && 'title' in before ? asWidget(before)
    : before && 'bindings' in before ? before : null
  if (previous?.archived && previous.sectionId !== current.sectionId) {
    await getCustomSection(tx, previous.sectionId, true)
  }
  if (isHomeWidgetChange(change)) {
    await getSection(tx, current.sectionId)
    if ('homeOrder' in after) {
      const row = await update(tx, current, { homePosition: previous?.homePosition ?? null })
      return changedHome(current, row, { homeOrder: true })
    }
    if ('homeResize' in after) {
      const row = await update(tx, current, { homeSize: previous?.homeSize ?? null })
      return changedHome(current, row, { homeResize: true })
    }
    return changed(current, await update(tx, current, { pinned: previous!.pinned }))
  }
  if (previous && !previous.archived) {
    const graph = kind === 'chart' && chartMeta(previous)
    if (graph) await validateChart(tx, graph, timeZone, access)
    else {
      await getCustomSection(tx, previous.sectionId)
      await resolveWidgetData(tx, [publicWidget(previous)], queryCalendar(timeZone, now), access, 'restore')
      await validateFormulaQueries(tx, [previous])
    }
  }
  const row = await update(tx, current, previous ? {
    ...previous, homePosition: previous.homePosition ?? null, homeSize: previous.homeSize ?? null,
  } : { archived: true, pinned: false, dismissed: false })
  return { ...changed(current, row, isOverviewMaterialization(change)), kind }
}
