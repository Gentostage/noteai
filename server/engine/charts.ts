import { and, eq, isNull, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { ChatScope } from '../../shared/chat'
import type { ChartWrite } from '../../shared/charts'
import type { ChartMeta } from '../../shared/model'
import { withTransaction, type Tx } from '../db'
import { sections, widgets, type Change, type Widget } from '../db/schema'
import { checkVersion, getCustomSection } from './catalog'
import { EngineError } from './errors'
import { executeQuery } from './query'
import { queryCalendar } from './query/filters'
import { chatAccess, isScopeViolation, type ChatAccess } from './scope'
import { builtIn } from './widget-layout'

// Совместимость с API графиков и снимками журнала до 0009.
// График с собственным оформлением остаётся той же строкой виджета.
export function chartMeta(widget: Widget): ChartMeta | undefined {
  const { root, bindings, id, sectionId, title, version, position, archived } = widget
  if (root.kind !== 'chart') return
  const binding = bindings[root.slot]
  if (binding?.kind !== 'query') return
  return { id, sectionId, title, version, position, archived, type: root.chartType, query: binding.query }
}

export function asWidget({ type, query, ...meta }: ChartMeta): Widget {
  return { ...meta, ...builtIn('chart', [], type), bindings: { data: { kind: 'query', query } }, pinned: false, dismissed: false, homePosition: null, homeSize: null }
}

export async function validateChart(tx: Tx, { sectionId, query }: Pick<ChartMeta, 'sectionId' | 'query'>, timeZone: string, access?: ChatAccess) {
  const local = access?.publishedIn(sectionId)
  await getCustomSection(tx, sectionId)
  await executeQuery(tx, query, queryCalendar(timeZone, new Date()), local)
}

export function listCharts({ pool, scope }: { pool: Pool, scope?: ChatScope }) {
  return withTransaction(pool, async tx => {
    const access = await chatAccess(tx, scope)
    const rows = await tx.select({ widget: widgets }).from(widgets).innerJoin(sections, eq(sections.id, widgets.sectionId))
      .where(and(eq(widgets.archived, false), eq(sections.archived, false), isNull(sections.builtin),
        sql`${widgets.root}->>'kind' = 'chart'`,
        access?.sectionId ? eq(widgets.sectionId, access.sectionId) : undefined)).orderBy(widgets.position)
    const visible: ChartMeta[] = []
    for (const { widget } of rows) {
      const chart = chartMeta(widget)
      if (!chart) continue
      try {
        await access?.query(chart.query)
        visible.push(chart)
      }
      catch (error) {
        if (!isScopeViolation(error)) throw error
      }
    }
    return visible
  }, 'read')
}

export async function writeChart(tx: Tx, input: ChartWrite, timeZone: string, access?: ChatAccess): Promise<Change> {
  const { chartId, expectedVersion } = input
  let before: Widget | null = null
  if (chartId) {
    const [existing] = await tx.select().from(widgets).where(and(eq(widgets.id, chartId),
      access?.sectionId ? eq(widgets.sectionId, access.sectionId) : undefined))
    const chart = existing && chartMeta(existing)
    if (!existing || !chart || existing.archived) {
      if (access?.sectionId) access.reject(chartId, 'chartId')
      throw new EngineError('NOT_FOUND', 'График не найден.', { chartId })
    }
    await access?.query(chart.query)
    await getCustomSection(tx, existing.sectionId, true)
    checkVersion(existing, expectedVersion)
    before = existing
  }
  let after: Widget | undefined
  if ('query' in input) {
    const { sectionId, title, type, query } = input
    await validateChart(tx, input, timeZone, access)
    const layout = builtIn('chart', [], type)
    const row = { sectionId, title, root: layout.root, bindings: { data: { kind: 'query' as const, query } } }
    let position = before?.position
    if (!before || before.sectionId !== sectionId) {
      const [last] = await tx.select({ position: sql<number>`coalesce(max(${widgets.position}), 0)` })
        .from(widgets).where(eq(widgets.sectionId, sectionId))
      position = last!.position + 1
    }
    const result = before
      ? await tx.update(widgets).set({ ...row, position, version: before.version + 1,
          homePosition: before.sectionId === sectionId ? before.homePosition : null,
          homeSize: before.sectionId === sectionId ? before.homeSize : null,
        }).where(eq(widgets.id, before.id)).returning()
      : await tx.insert(widgets).values({ ...row, style: layout.style, position: position! }).returning()
    after = result[0]
  }
  else if (before) {
    [after] = await tx.update(widgets).set({ archived: true, dismissed: true, pinned: false, version: before.version + 1 })
      .where(eq(widgets.id, before.id)).returning()
  }
  if (!after) throw new EngineError('DATABASE', 'Не удалось сохранить график.')
  return { kind: 'chart', parentId: null, before, after }
}
