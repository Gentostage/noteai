import { formatCell } from '../../../shared/format'
import type { CellValue, QueryColumn } from '../../../shared/model'
import type { WidgetBlock, WidgetView } from '../../../shared/widgets'
import { EngineError } from '../errors'

function numericColumn(column: QueryColumn) {
  return column.type === 'integer' || column.type === 'decimal' || column.type === 'money'
}

function invalid(message: string, validationReason: string): never {
  throw new EngineError('VALIDATION', message, {}, validationReason)
}

function mixedCurrencies(message: string): never {
  throw new EngineError('MIXED_CURRENCIES', message)
}

function scalarColumn(view: WidgetView, slot: string) {
  const binding = view.bindings[slot]
  const columns = view.data[slot]!.columns
  const key = binding?.kind === 'query' ? binding.key : undefined
  return key ? columns.find(column => column.key === key) : columns[0]
}

function moneyValues(value: CellValue | undefined) {
  if (Array.isArray(value)) return value
  return value && typeof value === 'object' && 'currency' in value ? [value] : []
}

function scalarAmount(value: CellValue | undefined) {
  if (value && typeof value === 'object' && 'error' in value) {
    if (value.error === 'MIXED_CURRENCIES') mixedCurrencies('Для шкалы нужно значение в одной валюте.')
    invalid('Для шкалы нужно значение без ошибки вычисления.', 'commands[].bindings, ошибка вычисления значения шкалы')
  }
  const amounts = moneyValues(value)
  if (amounts.length > 1) mixedCurrencies('Для шкалы нужно значение в одной валюте.')
  if (amounts[0]) return amounts[0]
  return typeof value === 'number' || typeof value === 'string' ? { amount: String(value), currency: undefined } : undefined
}

function checkScale(view: WidgetView, block: Extract<WidgetBlock, { kind: 'progress' | 'dots' }>, checkLayout: boolean) {
  const currentColumn = scalarColumn(view, block.slot)
  const limitColumn = scalarColumn(view, block.limit)
  if (!currentColumn || !limitColumn || !numericColumn(currentColumn) || !numericColumn(limitColumn)) {
    invalid('Выберите числовой столбец для значения и предела шкалы.', 'commands[].bindings, для шкалы нужны числовые столбцы')
  }
  if ((currentColumn.type === 'money') !== (limitColumn.type === 'money') ||
    (currentColumn.unit ?? null) !== (limitColumn.unit ?? null)) {
    invalid('Значение и предел шкалы должны быть в одних единицах.', 'commands[].bindings, у значения и предела разные единицы')
  }
  if (block.kind === 'dots' && currentColumn.type === 'money') {
    invalid('Для точек выберите количество, для денежных величин используйте progress.', 'commands[].bindings, точки не отображают деньги')
  }
  const current = scalarAmount(view.data[block.slot]!.rows[0]?.[currentColumn.key])
  const limit = scalarAmount(view.data[block.limit]!.rows[0]?.[limitColumn.key])
  if (current && limit && current.currency !== limit.currency) {
    mixedCurrencies('Значение и предел шкалы должны быть в одной валюте.')
  }
  if (limit && (limit.amount.startsWith('-') || !/[1-9]/.test(limit.amount))) {
    invalid(`Предел шкалы в привязке «${block.limit}» должен быть больше нуля.`, 'commands[].bindings, предел шкалы неположительный')
  }
  if (block.kind === 'dots') {
    const whole = (value: string) => /^\d+(?:\.0+)?$/.test(value)
    if ((current && !whole(current.amount)) || (limit && !whole(limit.amount))) {
      invalid('Для точек нужны целые неотрицательные значения.', 'commands[].bindings, для точек нужны целые неотрицательные значения')
    }
    // Если лимит вырос после настройки, интерфейс заменит точки полосой.
    if (checkLayout && limit && Number(limit.amount) > 32) {
      invalid('Для предела больше 32 используйте полосу progress вместо точек dots.', 'commands[].bindings, предел слишком велик для точек')
    }
  }
}

function checkPlot(view: WidgetView, slot: string, type: 'number' | 'line' | 'bar' | 'sparkline') {
  const binding = view.bindings[slot]
  const { columns, rows } = view.data[slot]!
  const query = binding?.kind === 'query' ? binding.query : undefined
  const dimensions = new Set(query?.groupBy.map(({ key }) => key))
  const measures = columns.filter(column => numericColumn(column) && !dimensions.has(column.key))
  const key = binding?.kind === 'query' && binding.key
  const chosenKey = key || (type === 'number' ? query?.ratios[0]?.key : undefined)
  const chosen = chosenKey ? measures.find(column => column.key === chosenKey) : measures[0]
  const plotted = type === 'sparkline' || type === 'number' ? (chosen ? [chosen] : []) : measures
  if (!plotted.length) {
    invalid('Выберите числовой столбец или агрегат для графика.', 'commands[].bindings, для графика нужен числовой столбец')
  }
  if (type === 'number') return

  const currencies = new Set<string>()
  for (const column of plotted.filter(({ type }) => type === 'money')) {
    for (const row of rows) {
      for (const amount of moneyValues(row[column.key])) currencies.add(amount.currency)
    }
  }
  if (currencies.size > 1) {
    mixedCurrencies('График сравнивает значения в одной валюте. Используйте отдельные графики по валютам или таблицу.')
  }
}

export function checkWidgetBlocks(
  view: WidgetView,
  report: (slot: string, error: unknown) => void,
  { layoutTimeZone, allowEmptyChart }: { layoutTimeZone?: string, allowEmptyChart: boolean },
) {
  function visit(block: WidgetBlock, narrow: boolean) {
    if ('children' in block) {
      const childIsNarrow = narrow || (block.kind !== 'stack' && block.children.length > 1)
      for (const child of block.children) visit(child, childIsNarrow)
      return
    }
    if (!('slot' in block) || !block.slot) return
    const { slot } = block
    const result = view.data[slot]
    if (!result || view.errors[slot]) return
    try {
      if (block.kind === 'progress' || block.kind === 'dots') {
        if (!view.errors[block.limit] && view.data[block.limit]) checkScale(view, block, layoutTimeZone !== undefined)
      }
      else if (block.kind === 'sparkline') {
        checkPlot(view, slot, 'sparkline')
      }
      else if (block.kind === 'chart' && block.chartType !== 'table') {
        checkPlot(view, slot, block.chartType)
      }
      else if (block.kind === 'list' || block.kind === 'chart') {
        if (!result.columns.length && !allowEmptyChart) {
          invalid('Выберите столбцы для списка или таблицы.', 'commands[].bindings, для списка или таблицы нужны столбцы')
        }
      }
      else {
        const column = scalarColumn(view, slot)
        if (!column) invalid('Для этого блока нужен столбец результата запроса.', 'commands[].bindings, в результате нет столбца блока')
        if (block.kind === 'value' && !numericColumn(column)) {
          invalid('Выберите числовой столбец для значения.', 'commands[].bindings, для значения нужен числовой столбец')
        }
        if (narrow && layoutTimeZone) {
          const value = result.rows[0]?.[column.key]
          const length = formatCell(value, column, layoutTimeZone).length
          if (moneyValues(value).length > 1 || length > (numericColumn(column) ? 18 : 64)) {
            invalid('Значению нужна отдельная строка. Перенесите блок в stack.', 'commands[], значению нужна отдельная строка')
          }
        }
      }
    }
    catch (error) { report(slot, error) }
  }
  visit(view.root, false)
}
