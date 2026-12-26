import { and, eq, gt, inArray, max, or, sql } from 'drizzle-orm'
import { parseDate } from '@internationalized/date'
import type { Pool } from 'pg'
import type { ChatScope } from '../../shared/chat'
import type { HomePage, HomeSection } from '../../shared/home'
import type { UpcomingItem } from '../../shared/upcoming'
import { widgetDefinitionSchema, widgetsForHome, type WidgetMeta } from '../../shared/widgets'
import { withTransaction, type Tx } from '../db'
import { changeGroups, journal, widgets } from '../db/schema'
import { readCatalog } from './catalog'
import { readLatest } from './home-latest'
import type { EventTable } from './obligation-query'
import { registerClock, refreshBoundary, type QueryCalendar } from './query/events'
import { queryCalendar } from './query/filters'
import { chatAccess, scopeViolation } from './scope'
import { readUpcoming } from './upcoming'
import { resolveWidgetData } from './widget-data'
import { suggestWidgets } from './widget-suggestions'
import { publicWidget } from './widget-views'

type Context = { pool: Pool, timeZone?: string, now?: Date, scope?: ChatScope }
type Catalog = Awaited<ReturnType<typeof readCatalog>>
type PageCalendar = QueryCalendar & { page: NonNullable<QueryCalendar['page']> }
type Layout = Map<string, WidgetMeta[]>

function pageCalendar(catalog: Catalog, timeZone: string, now: Date): PageCalendar {
  const tables = new Map<string, EventTable>()
  for (const meta of catalog.collections) tables.set(meta.id, { meta, fields: new Map() })
  for (const field of catalog.fields) tables.get(field.collectionId)!.fields.set(field.id, field)
  return { ...queryCalendar(timeZone, now), page: { catalog, tables } }
}

async function layout(tx: Tx, catalog: Catalog) {
  const result: Layout = new Map()
  const visible = catalog.sections.filter(section => !section.hiddenOnHome)
  if (!visible.length) return result
  const stored = await tx.select().from(widgets).where(and(
    inArray(widgets.sectionId, visible.map(s => s.id)), or(eq(widgets.archived, false), eq(widgets.dismissed, true)),
  ))
  for (const [sectionId, rows] of Map.groupBy(stored, widget => widget.sectionId)) {
    // Удаление последней карточки оставляет пустой обзор, без автоматического подбора.
    const items = widgetsForHome(rows.filter(row => !row.archived).map(publicWidget))
    result.set(sectionId, items.flatMap((item) => {
      const { style, root, bindings } = item
      const definition = widgetDefinitionSchema.safeParse({ style, root, bindings })
      return definition.success ? [{ ...item, ...definition.data }] : []
    }))
  }
  return result
}

async function cards(tx: Tx, calendar: PageCalendar, sections: Catalog['sections'], stored: Layout) {
  const result: WidgetMeta[] = []
  for (const { id, hiddenOnHome } of sections) {
    if (hiddenOnHome) continue
    // Автоматическая подборка зависит от самих записей, включая новые.
    result.push(...(stored.get(id) ?? widgetsForHome(await suggestWidgets(tx, id, calendar))))
  }
  return result
}

// Для настройки в чате нужны только имена, версии и порядок, без вычисления значений страницы.
export function readHomeWidgets({ pool, timeZone = 'UTC', now = new Date(), scope }: Context) {
  return withTransaction(pool, async (tx, schemaVersion) => {
    if ((await chatAccess(tx, scope))?.sectionId) scopeViolation()
    const catalog = await readCatalog(tx, schemaVersion)
    return cards(tx, pageCalendar(catalog, timeZone, now), catalog.sections, await layout(tx, catalog))
  }, 'read')
}

function instant(item: UpcomingItem, timeZone: string) {
  return item.dateType === 'date' ? parseDate(item.date).toDate(timeZone).getTime() : Date.parse(item.date)
}

type Snapshot = { position: number, stored: Layout, value: Omit<HomePage, 'catalog'> & { catalog: Catalog } }
type Cache = { current?: Snapshot }

async function revision(tx: Tx, previous?: Snapshot) {
  if (!previous) {
    const [row] = await tx.select({ position: max(changeGroups.position) }).from(changeGroups)
    return { position: row?.position ?? 0, layoutChanged: true }
  }
  // Между двумя чтениями могло сохраниться несколько групп, в том числе отмена.
  const [delta] = await tx.select({
    position: max(changeGroups.position),
    layoutChanged: sql<boolean>`bool_or(${journal.kind} in ('widget', 'chart'))`,
  }).from(changeGroups).leftJoin(journal, eq(journal.groupId, changeGroups.id))
    .where(gt(changeGroups.position, previous.position))
  return { position: delta?.position ?? previous.position, layoutChanged: !!delta?.layoutChanged }
}

// Один снимок на экземпляр API. Авторизация всегда идёт до чтения, версия журнала
// проверяется под той же блокировкой, что и данные. Любая отмена тоже создаёт группу.
export function homeReader(pool: Pool, timeZone: string) {
  const snapshot: Cache = {}
  return (now = new Date()) => readHome({ pool, timeZone, now }, snapshot)
}

export function readHome({ pool, timeZone = 'UTC', now = new Date(), scope }: Context, cache?: Cache): Promise<HomePage> {
  return withTransaction(pool, async (tx, schemaVersion) => {
    if ((await chatAccess(tx, scope))?.sectionId) scopeViolation()
    const previous = cache?.current?.value.catalog.schemaVersion === schemaVersion ? cache.current : undefined
    const change = cache && await revision(tx, previous)
    const active = previous && now.getTime() >= Date.parse(previous.value.serverNow)
      && now.getTime() < Date.parse(previous.value.nextChangeAt) ? previous : undefined
    if (active && active.position === change?.position) return { ...active.value, serverNow: now.toISOString() }
    let complete = true
    const catalog = previous?.value.catalog ?? await readCatalog(tx, schemaVersion)
    // Без столбцов с точным временем единственная граница — ближайшая полночь.
    // Правка значений в течение этих суток её не сдвинет.
    const midnight = active && !catalog.fields.some(f => f.type === 'datetime') ? active.value.nextChangeAt : undefined
    const calendar = pageCalendar(catalog, timeZone, now)
    const stored = previous && !change?.layoutChanged ? previous.stored : await layout(tx, catalog)
    const { tables } = calendar.page

    async function read(sections: Catalog['sections']): Promise<Omit<HomePage, 'catalog' | 'serverNow'>> {
      try {
        // Один снимок и один пакет данных для всех разделов в штатном случае.
        // SAVEPOINT позволяет после ошибки SQL дочитать соседние разделы.
        return await tx.transaction(async (part) => {
          const clock = { ...calendar, clocks: new Map() }
          const ids = new Set(sections.map(s => s.id))
          const sources = new Map([...tables].filter(([, source]) => ids.has(source.meta.sectionId)))
          for (const { meta, fields } of sources.values()) {
            const date = meta.event?.dateFieldId ? fields.get(meta.event.dateFieldId) : undefined
            if (date?.type === 'datetime') registerClock(clock, meta.id, date.id, date.type)
          }
          const visible = sections.filter(s => !s.hiddenOnHome)
          const shown = new Set(visible.map(s => s.id))
          const upcoming = await readUpcoming(part, sources, clock)
          const latest = await readLatest(part, [...sources.values()].filter(s => shown.has(s.meta.sectionId)), clock)
          const items = await cards(part, clock, sections, stored)
          const views = Object.groupBy(await resolveWidgetData(part, items, clock), widget => widget.sectionId)
          const nextChangeAt = midnight ?? (await refreshBoundary(part, clock, true)).nextChangeAt
          const groups: HomeSection[] = visible.map(({ id }) => ({ id, latest: latest.get(id), items: views[id] ?? [] }))
          return { sections: groups, upcoming, nextChangeAt }
        })
      }
      catch (error) {
        if (!sections.length) throw error
        if (sections.length === 1) {
          complete = false
          console.warn('Не удалось прочитать раздел на Главной', error instanceof Error ? error.name : 'Ошибка чтения')
          const { nextChangeAt } = await refreshBoundary(tx, calendar, true)
          const [section] = sections
          return { sections: section!.hiddenOnHome ? [] : [{ id: section!.id, items: [] }], upcoming: [], nextChangeAt }
        }
        const middle = Math.floor(sections.length / 2)
        const left = await read(sections.slice(0, middle))
        const right = await read(sections.slice(middle))
        return {
          sections: left.sections.concat(right.sections),
          upcoming: left.upcoming.concat(right.upcoming).sort((a, b) => Number(b.status === 'overdue') - Number(a.status === 'overdue')
            || instant(a, timeZone) - instant(b, timeZone)
            || (a.priority ?? Infinity) - (b.priority ?? Infinity) || a.id.localeCompare(b.id)),
          nextChangeAt: left.nextChangeAt < right.nextChangeAt ? left.nextChangeAt : right.nextChangeAt,
        }
      }
    }

    const value = { catalog, serverNow: calendar.now, ...await read(catalog.sections) }
    if (complete && cache && change) cache.current = { position: change.position, stored, value }
    return value
  }, 'read')
}
