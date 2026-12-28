import { BarChart, LineChart } from 'echarts/charts'
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components'
import { init, use } from 'echarts/core'
import { SVGRenderer } from 'echarts/renderers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chartColumns, chartNumber, chartOptions } from '../app/utils/chart-render'
import type { Catalog, ChartMeta, FieldMeta, QueryResult } from '../shared/model'

const collectionId = 'c4ca7296-69a6-42b3-9551-d545367e614c'
const dayId = 'bcfdad77-afb5-4358-bdcb-372e4b7f9ee0'
const priceId = '3de13050-12fd-4697-8ba3-c606dfd266bc'
const locationId = '3ca4ea5f-44a7-4a46-8dfd-6a730ecde50c'

function field(id: string, name: string, type: FieldMeta['type']): FieldMeta {
  return { id, name, type, collectionId, unit: null, targetCollectionId: null, aggregates: [], archived: false, position: 0, version: 1 }
}

const catalog: Catalog = {
  schemaVersion: 1, sections: [], collections: [], options: [], relations: [],
  fields: [field(dayId, 'Дата', 'date'), field(priceId, 'Стоимость <брутто>', 'money'), field(locationId, 'Зал', 'link')],
}
const query: ChartMeta['query'] = {
  collectionId,
  select: [], filters: [], ratios: [], orderBy: [], limit: 10,
  groupBy: [{ key: 'day', field: { fieldId: dayId }, period: 'day' }],
  aggregates: [{ key: 'total', op: 'sum', field: { fieldId: priceId } }],
}

use([BarChart, LineChart, GridComponent, LegendComponent, TooltipComponent, SVGRenderer])
afterEach(() => vi.useRealTimers())

function tooltipText(options: ReturnType<typeof chartOptions>, dataIndex: number) {
  const tooltip = options?.tooltip
  const formatter = Array.isArray(tooltip) ? tooltip[0]?.formatter : tooltip?.formatter
  if (typeof formatter !== 'function') throw new Error('В подсказке отсутствует форматирование')
  return formatter({
    componentType: 'series', componentSubType: 'bar', componentIndex: 0, seriesIndex: 0,
    name: '', dataIndex, data: 0, value: 0, $vars: [],
  }, '', () => {})
}

describe('Отрисовка графиков', () => {
  it('показывает рассчитанную базой цену посещения из готового денежного отношения', () => {
    const withRatio: ChartMeta['query'] = {
      ...query,
      groupBy: [],
      aggregates: [...query.aggregates, { key: 'visits', op: 'count' }],
      ratios: [{ key: 'costPerVisit', numerator: 'total', denominator: 'visits' }],
    }
    const result: QueryResult = {
      columns: [{ key: 'total', type: 'money' }, { key: 'visits', type: 'decimal' }, { key: 'costPerVisit', type: 'money' }],
      rows: [{ total: { amount: '600.93', currency: 'RUB' }, visits: '3', costPerVisit: { amount: '200.31', currency: 'RUB' } }],
    }
    expect(chartNumber(withRatio, result, 'Europe/Moscow')).toBe('200,31\u00a0₽')
  })

  it('показывает в подсказке исходную денежную строку и экранирует пользовательские значения', () => {
    const byLocation = { ...query, groupBy: [{ key: 'room', field: { fieldId: locationId } }] }
    const result: QueryResult = {
      columns: [{ key: 'room', type: 'link' }, { key: 'total', type: 'money' }],
      rows: [
        { room: { id: locationId, label: '<b>Зал & студия</b>' }, total: { amount: '9007199254740993.19', currency: 'RUB' } },
        { room: { id: locationId, label: 'Зал' }, total: { amount: '-1.5', currency: 'RUB' } },
      ],
    }
    const columns = chartColumns(byLocation, catalog, result.columns)
    expect(columns.map(({ label }) => label)).toEqual(['Зал', 'Сумма · Стоимость <брутто>'])
    const options = chartOptions({ type: 'bar', query: byLocation, columns, rows: result.rows, timeZone: 'Europe/Moscow', dark: true })
    expect(options).toMatchObject({
      legend: { show: false },
      xAxis: { type: 'category', data: ['<b>Зал & студия</b>', 'Зал'] },
      color: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
      tooltip: { trigger: 'axis', triggerOn: 'mousemove|click|mousewheel', axisPointer: { axis: 'x', snap: true } },
      series: [{
        barMaxWidth: 24,
        itemStyle: { borderRadius: [4, 4, 0, 0] },
        data: [expect.any(Number), { value: -1.5, itemStyle: { borderRadius: [0, 0, 4, 4] } }],
      }],
    })
    expect(tooltipText(options, 0)).toBe('&lt;b&gt;Зал &amp; студия&lt;/b&gt;<br>Сумма · Стоимость &lt;брутто&gt;: 9\u00a0007\u00a0199\u00a0254\u00a0740\u00a0993,19\u00a0₽')
  })

  it('оставляет дату на оси X, строит два ряда на одной оси Y и показывает легенду', () => {
    vi.setSystemTime(new Date('2026-03-03T12:00:00Z'))
    const twoMeasures: ChartMeta['query'] = { ...query, aggregates: [...query.aggregates, { key: 'entries', op: 'count' }] }
    const result: QueryResult = {
      columns: [{ key: 'day', type: 'date' }, { key: 'total', type: 'money' }, { key: 'entries', type: 'decimal' }],
      rows: [
        { day: '2025-12-23', total: { amount: '1.50', currency: 'RUB' }, entries: '3' },
        { day: '2026-03-02', total: { amount: '4.20', currency: 'RUB' }, entries: '7' },
        { day: '2026-03-03', total: null, entries: '8' },
      ],
    }
    const columns = chartColumns(twoMeasures, catalog, result.columns)
    const options = chartOptions({ type: 'line', query: twoMeasures, columns, rows: result.rows, timeZone: 'America/New_York', dark: false })
    const dates = ['2025-12-23', '2026-03-02', '2026-03-03'].map(value => Date.parse(value))
    expect(options).toMatchObject({
      xAxis: { type: 'time', minInterval: 86_400_000 },
      yAxis: { type: 'value', splitNumber: 2, splitLine: { showMinLine: false, lineStyle: { width: 1, type: 'solid' } } },
      textStyle: { fontFamily: "'Onest Variable', system-ui, sans-serif" },
      legend: { show: true },
      color: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'],
      series: [
        { data: [[dates[0], 1.5], [dates[1], 4.2], [dates[2], null]], lineStyle: { width: 2 } },
        { data: [[dates[0], 3], [dates[1], 7], [dates[2], 8]], lineStyle: { width: 2 } },
      ],
    })
    expect(tooltipText(options, 0)).toContain('23 декабря 2025')
    expect(tooltipText(options, 1)).toContain('Вчера')
    expect(tooltipText(options, 2)).toContain('Сегодня')
  })

  it('рисует редкую сетку и подписывает последнюю точку при пустом значении в конце', () => {
    vi.setSystemTime(new Date('2026-03-03T12:00:00Z'))
    const result: QueryResult = {
      columns: [{ key: 'day', type: 'date' }, { key: 'total', type: 'money' }],
      rows: [
        { day: '2026-03-01', total: { amount: '12.3', currency: 'RUB' } },
        { day: '2026-03-02', total: { amount: '18.75', currency: 'RUB' } },
        { day: '2026-03-03', total: null },
      ],
    }
    const columns = chartColumns(query, catalog, result.columns)
    const options = chartOptions({ type: 'line', query, columns, rows: result.rows, timeZone: 'Europe/Moscow', dark: false })
    if (!options) throw new Error('В графике нет числовых рядов')
    const plot = init(null, undefined, { renderer: 'svg', ssr: true, width: 340, height: 205 })
    try {
      plot.setOption(options)
      const svg = plot.renderToSVGString()
      const lines = svg.match(/stroke="#e8e8e8"/g) ?? []
      expect(lines.length).toBeGreaterThanOrEqual(2)
      expect(lines.length).toBeLessThanOrEqual(3)
      expect(svg).toContain('18,75')
      expect(svg).toContain('Onest Variable')
    } finally {
      plot.dispose()
    }
  })

  it('показывает только фактическую дату при единственном измерении', () => {
    vi.setSystemTime(new Date('2026-12-25T12:00:00Z'))
    const columns = chartColumns(query, catalog, [{ key: 'day', type: 'date' }, { key: 'total', type: 'money' }])
    const rows = [{ day: '2026-12-25', total: { amount: '25', currency: 'RUB' } }]
    const options = chartOptions({ type: 'bar', query, columns, rows, timeZone: 'Europe/Moscow', dark: false })
    const plot = init(null, undefined, { renderer: 'svg', ssr: true, width: 324, height: 206 })
    try {
      plot.setOption(options!)
      const svg = plot.renderToSVGString()
      expect(svg).toContain('Сегодня')
      expect(svg).not.toContain('Вчера')
      expect(svg).not.toContain('26 декабря')
    } finally {
      plot.dispose()
    }
  })

  it.each(['line', 'bar'] as const)('на узком экране у %s показывает короткие даты измерений и равномерно прореживает их', (type) => {
    const days = ['01', '03', '06', '09', '11']
    const rows = days.map((day, index) => ({
      day: `2026-03-${day}`, total: { amount: String(index + 1), currency: 'RUB' },
    }))
    const columns = chartColumns(query, catalog, [{ key: 'day', type: 'date' }, { key: 'total', type: 'money' }])
    for (const { width, shown } of [{ width: 324, shown: days }, { width: 144, shown: ['01', '06', '11'] }]) {
      const options = chartOptions({ type, query, columns, rows, timeZone: 'Europe/Moscow', dark: false, mobileWidth: width })
      expect(options).toMatchObject({
        xAxis: { type: 'time', axisLabel: { customValues: shown.map(day => Date.parse(`2026-03-${day}`)) } },
      })
      const plot = init(null, undefined, { renderer: 'svg', ssr: true, width, height: 205 })
      try {
        plot.setOption(options!)
        const svg = plot.renderToSVGString()
        for (const day of shown) expect(svg).toContain(`>${Number(day)}.03</text>`)
      } finally {
        plot.dispose()
      }
    }
  })

  it('сохраняет ось времени при выборе даты вместе со ссылкой, подписывает начало и конец ряда', () => {
    vi.setSystemTime(new Date('2026-12-25T12:00:00Z'))
    const request = {
      ...query, groupBy: [], aggregates: [],
      select: [{ key: 'room', field: { fieldId: locationId } }, { key: 'day', field: { fieldId: dayId } },
        { key: 'total', field: { fieldId: priceId } }],
    }
    const columns = chartColumns(request, catalog, [
      { key: 'room', type: 'link' }, { key: 'day', type: 'date' }, { key: 'total', type: 'money' },
    ])
    const rows = ['2026-03-01', '2026-12-24', '2026-12-25'].map((day, i) => ({
      day, room: { id: locationId, label: 'Зал' }, total: { amount: String(i + 1), currency: 'RUB' },
    }))
    const options = chartOptions({ type: 'line', query: request, columns, rows, timeZone: 'Europe/Moscow', dark: false })
    expect(options).toMatchObject({ xAxis: { type: 'time' } })
    const plot = init(null, undefined, { renderer: 'svg', ssr: true, width: 324, height: 206 })
    try {
      plot.setOption(options!)
      const svg = plot.renderToSVGString()
      expect(svg).toContain('1 марта')
      expect(svg).toContain('Сегодня')
    } finally {
      plot.dispose()
    }
  })

  it.each([
    ['line', 'date', ['2026-02-01', '2026-03-01', '2026-03-02'], 'Вчера'],
    ['bar', 'datetime', ['2026-02-01T04:30:00.012345Z', '2026-03-01T04:30:00.012345Z', '2026-03-02T03:30:00.012345Z'], 'Вчера, 06:30'],
  ] as const)('рисует пропорциональные интервалы для %s с измерением %s и обратным входным порядком', (type, dimension, dates, tooltipDate) => {
    vi.setSystemTime(new Date('2026-03-03T12:00:00Z'))
    const amounts = ['12.3', '33.17', '18.75']
    const rows: QueryResult['rows'] = dates.map((day, index) => ({ day, total: { amount: amounts[index]!, currency: 'RUB' } })).reverse()
    const request = dimension === 'date' ? query : {
      ...query,
      groupBy: [], aggregates: [],
      select: [{ key: 'day', field: { fieldId: dayId } }, { key: 'total', field: { fieldId: priceId } }],
    }
    const columns = chartColumns(request, catalog, [{ key: 'day', type: dimension }, { key: 'total', type: 'money' }])
    const options = chartOptions({ type, query: request, columns, rows, timeZone: 'Europe/Moscow', dark: false })
    if (!options) throw new Error('В графике нет числовых рядов')

    expect(rows.map(({ day }) => day)).toEqual([...dates].reverse())
    expect(tooltipText(options, 2)).toMatch(new RegExp(`^${tooltipDate}.*18,75`, 'u'))
    const plot = init(null, undefined, { renderer: 'svg', ssr: true, width: 400, height: 230 })
    try {
      plot.setOption(options)
      const svg = plot.renderToSVGString()
      const paths = type === 'line' ? [...svg.matchAll(/<path\b[^>]*d="([^"]*)"[^>]*stroke="#257de0"[^>]*>/g)]
        : [...svg.matchAll(/<path\b[^>]*d="([^"]*)"[^>]*fill="#257de0"[^>]*>/g)]
      const coordinates = type === 'line' ? paths.flatMap(([, path = '']) => [...path.matchAll(/[ML](-?\d+(?:\.\d+)?)/g)].map(([, x]) => Number(x)))
        : paths.map(([, path = '']) => Number(/^M(-?\d+(?:\.\d+)?)/.exec(path)?.[1]))
      expect(coordinates).toHaveLength(3)
      const [left, middle, right] = coordinates as [number, number, number]
      const [start, between, end] = dates.map(value => Date.parse(value)) as [number, number, number]
      expect(left).toBeLessThan(middle)
      expect(middle).toBeLessThan(right)
      expect((middle - left) / (right - left)).toBeCloseTo((between - start) / (end - start), 2)
      expect(svg).toContain('18,75')
      if (dimension === 'datetime') expect(svg).toContain('февраля, 03:00')
    } finally {
      plot.dispose()
    }
  })
})
