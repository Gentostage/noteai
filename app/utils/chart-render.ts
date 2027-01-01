import type { BarSeriesOption, LineSeriesOption } from 'echarts/charts'
import type { GridComponentOption, LegendComponentOption, TooltipComponentOption } from 'echarts/components'
import type { ComposeOption } from 'echarts/core'
import { formatCell } from '../../shared/format'
import type { Catalog, CellValue, ChartMeta, QueryColumn, QueryResult } from '../../shared/model'

type Query = ChartMeta['query']
type DisplayColumn = QueryColumn & { label: string }
type Series = LineSeriesOption | BarSeriesOption
type PlotOption = ComposeOption<Series | GridComponentOption | LegendComponentOption | TooltipComponentOption>

const aggregateHeading = {
  count: 'Количество', sum: 'Сумма', avg: 'Среднее', min: 'Минимум', max: 'Максимум', relatedCount: 'Количество',
}
const lightColors = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647']
const darkColors = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263']
const axisNumber = new Intl.NumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: 2 })
const fontFamily = "'Onest Variable', system-ui, sans-serif"

function russianLabel(key: string) {
  return /[а-яё]/i.test(key) && !key.includes('_') && /^[а-яё\d .,%/()+–—-]+$/i.test(key) ? key : undefined
}

export function chartColumns(query: Query, catalog: Catalog, columns: QueryColumn[]): DisplayColumn[] {
  const fieldNames = new Map(catalog.fields.map(({ id, name }) => [id, name]))
  const relationNames = new Map(catalog.relations.map(({ id, name }) => [id, name]))
  const labels = new Map<string, string>()
  for (const { key, field } of [...query.select, ...query.groupBy]) {
    const name = fieldNames.get(field.fieldId) ?? russianLabel(key)
    if (name) labels.set(key, name)
  }
  for (const aggregate of query.aggregates) {
    const { key, op } = aggregate
    const name = 'field' in aggregate ? fieldNames.get(aggregate.field.fieldId)
      : 'linkFieldId' in aggregate ? fieldNames.get(aggregate.linkFieldId)
        : 'relationId' in aggregate ? relationNames.get(aggregate.relationId) : undefined
    labels.set(key, russianLabel(key) ?? (name ? `${aggregateHeading[op]} · ${name}` : aggregateHeading[op]))
  }
  for (const { key, numerator, denominator } of query.ratios) {
    const above = labels.get(numerator)
    const below = labels.get(denominator)
    labels.set(key, russianLabel(key) ?? (above && below ? `${above} / ${below}` : 'Отношение'))
  }

  const used = new Set<string>()
  return columns.map((column, index) => {
    const name = labels.get(column.key) ?? russianLabel(column.key) ?? `Столбец ${index + 1}`
    let label = name
    for (let duplicate = 2; used.has(label); duplicate += 1) label = `${name} (${duplicate})`
    used.add(label)
    return { ...column, label }
  })
}

function isChartNumber(column: QueryColumn) {
  return column.type === 'integer' || column.type === 'decimal' || column.type === 'money'
}

export function chartNumber({ groupBy, ratios }: Query, result: QueryResult, timeZone: string, measureKey?: string) {
  const row = result.rows[0]
  if (!row) return undefined
  const measures = result.columns.filter(column => isChartNumber(column) && !groupBy.some(({ key }) => column.key === key))
  const ratioKey = ratios[0]?.key
  const column = measureKey ? measures.find(({ key }) => key === measureKey)
    : measures.find(({ key }) => key === ratioKey) ?? measures[0]
  return column ? formatCell(row[column.key], column, timeZone) : undefined
}

function plotNumber(value: CellValue | undefined) {
  const raw = value && typeof value === 'object' && 'amount' in value ? value.amount : value
  if ((typeof raw !== 'number' && typeof raw !== 'string') || raw === '') return null
  const projected = Number(raw)
  return Number.isFinite(projected) ? projected : null
}

function isTimeDimension(column: QueryColumn) {
  return column.type === 'date' || column.type === 'datetime'
}

function plotTime(value: CellValue | undefined) {
  // PostgreSQL возвращает микросекунды, ECharts работает с миллисекундами.
  return typeof value === 'string' ? Date.parse(value.replace(/(\.\d{3})\d+Z$/, '$1Z')) : NaN
}

function shortDateFormatter(times: number[], datetime: boolean, timeZone: string) {
  const first = times[0]!
  const last = times.at(-1)!
  const zone = datetime ? timeZone : 'UTC'
  const day = new Intl.DateTimeFormat('ru-RU', { timeZone: zone, day: '2-digit', month: '2-digit', year: 'numeric' })
  const firstDay = day.format(first)
  const lastDay = day.format(last)
  if (datetime && first !== last && firstDay === lastDay) {
    return new Intl.DateTimeFormat('ru-RU', { timeZone: zone, hour: '2-digit', minute: '2-digit' }).format
  }
  const short = new Intl.DateTimeFormat('ru-RU', {
    timeZone: zone, day: '2-digit', month: '2-digit',
    year: firstDay.slice(-4) !== lastDay.slice(-4) ? '2-digit' : undefined,
  })
  return (time: number) => short.format(time).replace(/^0/u, '')
}

function mobileDateTicks(times: number[], width: number, labelLength: number) {
  const unique = [...new Set(times)]
  if (unique.length < 2) return unique
  const first = unique[0]!
  const last = unique.at(-1)!
  // Оставляем место оси Y и краям. Окончательное пересечение подписей проверяет ECharts.
  const available = width - 58
  const labelWidth = labelLength * 6 + 6
  if (available < labelWidth) return [last]
  const gap = (last - first) * labelWidth / available
  if (unique.every((time, index) => !index || time - unique[index - 1]! >= gap)) return unique

  const selected = [first]
  const intervals = Math.floor(available / labelWidth)
  for (let index = 1; index < intervals; index += 1) {
    const target = first + index * (last - first) / intervals
    const minimum = selected.at(-1)! + gap
    let nearest: number | undefined
    for (const time of unique) {
      if (time < minimum) continue
      if (time > last - gap || (nearest !== undefined && Math.abs(time - target) >= Math.abs(nearest - target))) break
      nearest = time
    }
    if (nearest !== undefined) selected.push(nearest)
  }
  return [...selected, last]
}

const htmlEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

function escapeTooltip(text: string) {
  return text.replace(/[&<>"']/g, character => htmlEntities[character]!)
}

export function chartRows(query: Query, rows: QueryResult['rows'], columns: DisplayColumn[]) {
  const groups = new Set(query.groupBy.map(({ key }) => key))
  const groupedDimensions = columns.filter(column => groups.has(column.key))
  const valueDimensions = columns.filter(column => !isChartNumber(column))
  const defaultDimension = valueDimensions.find(isTimeDimension) ?? valueDimensions[0]
  const dimensions = groupedDimensions.length ? groupedDimensions : (defaultDimension ? [defaultDimension] : [])
  const timeDimension = dimensions.length === 1 ? dimensions.find(isTimeDimension) : undefined
  const timed = timeDimension ? rows.flatMap((row) => {
    const time = plotTime(row[timeDimension.key])
    return Number.isFinite(time) ? [{ row, time }] : []
  }).sort((a, b) => a.time - b.time) : undefined
  const plotRows = timed ? timed.map(({ row }) => row) : rows
  return { groups, dimensions, timeDimension, timed, plotRows }
}

export function chartOptions({ type, query, rows, columns, timeZone, dark, sparkColor, measureKey, mobileWidth }: {
  type: 'line' | 'bar'
  query: Query
  rows: QueryResult['rows']
  columns: DisplayColumn[]
  timeZone: string
  dark: boolean
  sparkColor?: string
  measureKey?: string
  mobileWidth?: number
}): PlotOption | undefined {
  const { groups, dimensions, timeDimension, timed, plotRows } = chartRows(query, rows, columns)
  // Для одной точки ECharts сам добавляет два соседних дня и может скрыть нужную дату.
  const timeline = timed?.length === 1 ? undefined : timed
  const measureColumns = columns.filter(column => !groups.has(column.key) && isChartNumber(column)
    && (!measureKey || column.key === measureKey))
  const measures = (sparkColor ? measureColumns.slice(0, 1) : measureColumns)
    .map(column => ({ column, points: plotRows.map(row => plotNumber(row[column.key])) }))
    .filter(({ points }) => points.some(value => value !== null))
  if (!measures.length) return undefined

  const headings = plotRows.map((row, index) => {
    const instant = timed?.[index]?.time
    if (instant !== undefined && timeDimension?.type === 'datetime') return formatCell(instant, timeDimension, timeZone)
    return dimensions.length ? dimensions.map(column => formatCell(row[column.key], column, timeZone)).join(' · ') : String(index + 1)
  })
  const categoryWidth = dimensions.some(({ type }) => type === 'datetime') ? 128 : 96

  const text = dark ? '#e5e5e5' : '#242424'
  const grid = dark ? '#353535' : '#e8e8e8'
  const background = dark ? '#191919' : '#ffffff'
  const multiple = measures.length > 1
  const textStyle = { color: text, fontFamily }
  const axisLabel = { ...textStyle, hideOverlap: true }
  const encode = timeline ? { x: 0, y: 1 } : undefined
  const series = measures.map(({ column, points }): Series => {
    const lastIndex = points.findLastIndex(value => value !== null)
    const lastLabel = formatCell(plotRows[lastIndex]?.[column.key], column, timeZone)
    const label = { ...textStyle, show: true, fontSize: 11, formatter: () => lastLabel }
    const data = points.map((value, index) => timeline ? [timeline[index]!.time, value] : value)
    if (type === 'line') {
      return {
        type, name: column.label, data, encode, lineStyle: { width: 2 }, symbol: 'circle', symbolSize: 5,
        showSymbol: plotRows.length < 20,
        endLabel: { ...label, valueAnimation: false, align: 'right', verticalAlign: 'bottom', distance: -4 },
      }
    }
    return {
      type, name: column.label, encode, barMaxWidth: 24, itemStyle: { borderRadius: [4, 4, 0, 0] },
      data: data.map((item, index) => {
        const value = points[index]
        if (value == null) return item
        const itemStyle = value < 0 ? { borderRadius: [0, 0, 4, 4] } : undefined
        if (index === lastIndex) {
          return { value: item, itemStyle, label: { ...label, position: value < 0 ? 'bottom' : 'top', align: 'right', distance: 2 } }
        }
        return itemStyle ? { value: item, itemStyle } : item
      }),
    }
  })

  if (sparkColor) {
    return {
      animation: false,
      color: [sparkColor],
      grid: { top: 5, right: 4, left: 4, bottom: 5 },
      xAxis: timeline ? { type: 'time', show: false } : { type: 'category', data: headings, show: false },
      yAxis: { type: 'value', show: false, scale: true },
      series: series.map(item => ({ ...item, endLabel: { show: false } })),
    }
  }

  const times = mobileWidth && timed?.length ? timed.map(({ time }) => time) : undefined
  const shortDate = times && timeDimension && shortDateFormatter(times, timeDimension.type === 'datetime', timeZone)
  const customValues = mobileWidth && times && shortDate
    ? mobileDateTicks(times, mobileWidth, Math.max(...times.map(time => shortDate(time).length)))
    : undefined

  return {
    animation: false,
    useUTC: Boolean(timeDimension),
    color: dark ? darkColors : lightColors,
    textStyle,
    grid: { top: 12, right: 12, left: 3, bottom: multiple ? 31 : 4 },
    legend: { show: multiple, bottom: 0, type: 'scroll', textStyle, pageTextStyle: textStyle },
    xAxis: {
      axisLine: { lineStyle: { color: grid } }, axisTick: { show: false },
      ...(timeline && timeDimension ? {
        type: 'time' as const,
        splitNumber: 3,
        minInterval: timeDimension.type === 'date' ? 86_400_000 : undefined,
        axisLabel: {
          ...axisLabel,
          customValues,
          showMinLabel: true, showMaxLabel: true,
          formatter: shortDate || ((value: number) => formatCell(
            timeDimension.type === 'date' ? new Date(value).toISOString().slice(0, 10) : value, timeDimension, timeZone,
          )),
        },
      } : {
        type: 'category' as const,
        data: shortDate && times?.length === 1 ? [shortDate(times[0]!)] : headings,
        axisLabel: { ...axisLabel, width: categoryWidth, overflow: 'truncate' as const },
      }),
    },
    yAxis: {
      type: 'value', splitNumber: 2, axisLabel: { ...textStyle, formatter: value => axisNumber.format(value) },
      splitLine: { showMinLine: false, lineStyle: { color: grid, type: 'solid', width: 1 } },
    },
    tooltip: {
      trigger: 'axis', triggerOn: 'mousemove|click|mousewheel', confine: true, renderMode: 'html',
      backgroundColor: background, borderColor: grid, textStyle,
      axisPointer: { axis: 'x', snap: true, type: 'line', lineStyle: { color: grid, type: 'solid' } },
      formatter: (items) => {
        const points = Array.isArray(items) ? items : [items]
        const index = points[0]?.dataIndex
        if (index === undefined) return ''
        const lines = points.flatMap(({ seriesIndex, dataIndex }) => {
          const entry = seriesIndex === undefined ? undefined : measures[seriesIndex]
          const row = plotRows[dataIndex]
          if (!entry || !row) return []
          const { column } = entry
          return [`${column.label}: ${formatCell(row[column.key], column, timeZone)}`]
        })
        return [headings[index] ?? '', ...lines].map(escapeTooltip).join('<br>')
      },
    },
    series,
  }
}
