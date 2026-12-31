import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { ChatScope } from '../../shared/chat'
import { configureWidgetSchema, type Overview, type WidgetMeta } from '../../shared/widgets'
import { withTransaction, type Tx } from '../db'
import { sections, widgetTemplates, widgets, type Widget } from '../db/schema'
import { checkVersion, getSection } from './catalog'
import { pageGoals } from './goal-query'
import { EngineError, parse } from './errors'
import { refreshBoundary } from './query/events'
import { queryCalendar } from './query/filters'
import { chatAccess, isScopeViolation, scopeViolation, type ChatAccess } from './scope'
import { preloadWidgetPage, resolveWidgetData } from './widget-data'
import { configureWidget } from './widget-settings'
import { suggestWidgets } from './widget-suggestions'

type Context = { pool: Pool, scope?: ChatScope, timeZone?: string, now?: Date }
type Section = Context & { sectionId: string }
type WidgetCalendar = ReturnType<typeof queryCalendar>

export function publicWidget({ archived: _archived, dismissed: _dismissed, ...widget }: Widget): WidgetMeta {
  return widget
}

export function sectionWidgets(tx: Tx, sectionId: string) {
  return tx.select().from(widgets).where(eq(widgets.sectionId, sectionId)).orderBy(asc(widgets.position), asc(widgets.id))
}

export async function visibleWidgets(rows: Widget[], access?: ChatAccess) {
  const visible = rows.filter(row => !row.archived)
  if (!access?.sectionId) return visible
  const local: Widget[] = []
  for (const row of visible) {
    try {
      await access.widget(row)
      local.push(row)
    }
    catch (error) {
      // Старый API допускал ручную настройку графика на чужой таблице.
      if (!isScopeViolation(error)) throw error
    }
  }
  return local
}

export async function sectionOverview(
  tx: Tx, id: string, calendar: WidgetCalendar, access?: ChatAccess, stored?: Widget[],
) {
  access?.section(id)
  if ((await getSection(tx, id)).builtin) return []
  const rows = stored ?? await sectionWidgets(tx, id)
  if (access?.sectionId) {
    const active = rows.filter(row => !row.archived)
    const page = await preloadWidgetPage(tx, active, calendar)
    if (page) {
      access.preload(page.catalog)
      await access.preloadWidgetReferences(active)
    }
  }
  const visible = await visibleWidgets(rows, access)
  // Удалённый по просьбе пользователя последний виджет не должен тут же
  // возникать заново. Отмена первого создания, напротив, возвращает подборку.
  if (!rows.some(row => !row.archived || row.dismissed)) return suggestWidgets(tx, id, calendar, access)
  return visible.map(publicWidget)
}

export async function listWidgets({ pool, sectionId, scope, timeZone = 'UTC', now = new Date() }: Section) {
  const id = parse(z.uuid().toLowerCase(), sectionId)
  return withTransaction(pool, async tx => sectionOverview(
    tx, id, queryCalendar(timeZone, now), await chatAccess(tx, scope),
  ), 'read')
}

export async function listWidgetTemplates({ pool, sectionId, scope }: Section) {
  const id = parse(z.uuid().toLowerCase(), sectionId)
  return withTransaction(pool, async tx => {
    const access = await chatAccess(tx, scope)
    access?.section(id)
    if ((await getSection(tx, id)).builtin) return []
    return tx.select().from(widgetTemplates).where(and(eq(widgetTemplates.sectionId, id),
      eq(widgetTemplates.archived, false))).orderBy(widgetTemplates.name)
  }, 'read')
}

export async function previewWidget(input: unknown, { pool, scope, timeZone = 'UTC', now = new Date() }: Context) {
  const request = parse(configureWidgetSchema, input)
  return withTransaction(pool, async tx => {
    const access = await chatAccess(tx, scope)
    const calendar = queryCalendar(timeZone, now)
    const items = await sectionOverview(tx, request.sectionId, calendar, access)
    const current = items.find(item => item.id === request.widgetId)
    if (!current) {
      if (access?.sectionId) access.reject(request.widgetId, 'widgetId')
      throw new EngineError('NOT_FOUND', 'Карточка не найдена в этом разделе. Обновите обзор.')
    }
    checkVersion(current, request.expectedVersion)
    const updated = await configureWidget(tx, current, request, access)
    const [preview] = await resolveWidgetData(tx, [{ ...current, ...updated }], calendar, access)
    return preview!
  }, 'read')
}

export async function readOverview({
  pool, sectionId, scope, timeZone = 'UTC', now = new Date(),
}: Context & { sectionId?: string }): Promise<Overview> {
  const id = parse(z.uuid().toLowerCase().optional(), sectionId)
  return withTransaction(pool, async tx => {
    const access = await chatAccess(tx, scope)
    if (!id && access?.sectionId) scopeViolation()
    const calendar = queryCalendar(timeZone, now)
    const items = id ? await sectionOverview(tx, id, calendar, access)
      : (await tx.select({ widget: widgets }).from(widgets).innerJoin(sections, eq(sections.id, widgets.sectionId))
          .where(and(eq(widgets.archived, false), eq(widgets.pinned, true), eq(sections.archived, false),
            eq(sections.hiddenOnHome, false), isNull(sections.builtin)))
          .orderBy(sections.position, sql`coalesce(${widgets.homePosition}, ${widgets.position})`, widgets.id)).map(row => publicWidget(row.widget))
    const goals = id ? await pageGoals(tx, [id], calendar) : []
    return { items: await resolveWidgetData(tx, items, calendar, access), ...(goals.length && { goals }),
      ...await refreshBoundary(tx, calendar) }
  }, 'read')
}
