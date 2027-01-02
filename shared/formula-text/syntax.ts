import type { Aggregate, ArithmeticOp } from '../fields'
import type { Query } from '../query'

export type Comparison = Extract<Query['filters'][number], { op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' }>
export type Period = Extract<Query['filters'][number], { op: 'inDateRange' }>['value']

export const arithmetic: Record<ArithmeticOp, string> = { add: '+', subtract: '-', multiply: '*', divide: '/' }
export const arithmeticAliases: Readonly<Record<string, ArithmeticOp>> = {
  '+': 'add', '-': 'subtract', '−': 'subtract', '*': 'multiply', '×': 'multiply',
  '/': 'divide', '\\': 'divide', ':': 'divide', '÷': 'divide',
}
export const comparisons: Record<Comparison['op'], string> = { eq: '=', ne: '<>', lt: '<', lte: '<=', gt: '>', gte: '>=' }
export const comparisonAliases = new Map(Object.entries(comparisons).map(([op, token]) => [token, op as Comparison['op']]))

export const functionLabels = {
  sum: 'СУММ', avg: 'СРЕДНЕЕ', min: 'МИН', max: 'МАКС', count: 'КОЛИЧЕСТВО',
  round: 'ОКРУГЛ', firstOf: 'ЕСЛИПУСТО',
} satisfies Record<Aggregate | 'round' | 'firstOf', string>
type FormulaFunction = keyof typeof functionLabels
export const normalizeName = (name: string) => name.trim().toLowerCase()
export const functions = new Map(Object.entries(functionLabels).flatMap(([op, label]) => [
  [normalizeName(label), op as FormulaFunction], [op.toLowerCase(), op as FormulaFunction],
] as const))

const periods = {
  all: 'всё время', today: 'сегодня', thisWeek: 'эта неделя', lastWeek: 'прошлая неделя',
  thisMonth: 'этот месяц', lastMonth: 'прошлый месяц', thisYear: 'этот год',
} satisfies Record<Exclude<Period['kind'], 'lastDays' | 'nextDays'>, string>
const periodsByName = new Map(Object.entries(periods).map(([kind, label]) => [label, kind as keyof typeof periods]))
const dayLabels = { lastDays: 'последние', nextDays: 'следующие' }

export function readPeriod(text: string): Period | undefined {
  const name = normalizeName(text).replace(/\s+/gu, ' ')
  const kind = periodsByName.get(name === 'все время' ? 'всё время' : name)
  if (kind) return { kind }
  const days = /^(последние|следующие) (\d+) (?:дней|дн\.?)$/u.exec(name)
  if (days && Number(days[2]) > 0 && Number(days[2]) <= 2147483647) {
    return { kind: days[1] === dayLabels.lastDays ? 'lastDays' : 'nextDays', days: Number(days[2]) }
  }
}

export function printPeriod(period: Period) {
  if ('days' in period) return `${dayLabels[period.kind]} ${period.days} дн.`
  return periods[period.kind]
}

export const periodHints = [
  ...Object.values(periods),
  ...([30, 90] as const).map(days => printPeriod({ kind: 'lastDays', days })),
]
