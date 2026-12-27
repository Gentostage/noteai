import type { PeriodReport } from '../../shared/chat'
import { currencySymbol, formatDecimal } from '../../shared/format'
import type { PeriodSummary } from '../engine/period-summary'

type Sum = PeriodSummary['sections'][number]['actions'][number]['current']['sums'][number]
const key = (sum: Sum) => sum.fieldId + '/' + (sum.currency ?? '')
const unit = (value: { currency?: string | null, unit?: string | null }) => {
  const suffix = value.currency ? currencySymbol(value.currency) : value.unit
  return suffix ? '\u00a0' + suffix : ''
}

// Короткие строки сохраняем вместе с шагом. Список сообщений не отдаёт запросы и ID источников.
export function periodReport(summary: PeriodSummary, timeZone: string): PeriodReport {
  const groups: PeriodReport = []
  for (const section of summary.sections) {
    const rows = []
    for (const action of section.actions) {
      const { name, current, previous } = action
      if (!current.count && !previous.count) continue
      rows.push({ label: name, value: `${formatDecimal(current.count)}, было ${formatDecimal(previous.count)}` })
      const before = new Map(previous.sums.map(s => [key(s), s]))
      const now = new Map(current.sums.map(s => [key(s), s]))
      for (const [id, sum] of new Map([...now, ...before])) {
        const amount = formatDecimal(now.get(id)?.amount ?? 0)
        const was = formatDecimal(before.get(id)?.amount ?? 0)
        rows.push({ label: sum.name, value: `${amount}${unit(sum)}, было ${was}` })
      }
    }
    for (const goal of section.goals) {
      const value = goal.direction === 'atMost' && !goal.met ? 'больше на ' + formatDecimal(goal.over) + unit(goal)
        : `${formatDecimal(goal.current)} из ${formatDecimal(goal.target)}${unit(goal)}`
      rows.push({ label: goal.name, value: goal.direction === 'atLeast' && goal.met ? value + ' · Выполнено' : value })
    }
    if (rows.length) groups.push({ heading: section.name, rows })
  }
  const { planner } = summary
  if (planner.done || planner.previousDone || planner.overdueCount) {
    const rows = []
    if (planner.done || planner.previousDone) rows.push({
      label: 'Сделано', value: `${formatDecimal(planner.done)}, было ${formatDecimal(planner.previousDone)}`,
    })
    if (planner.overdueCount) rows.push({
      label: 'Просрочено', value: planner.overdueCount === 1 ? `«${planner.overdue[0]!.label}»` : formatDecimal(planner.overdueCount),
    })
    groups.push({ heading: planner.name, rows })
  }
  const rows = summary.upcoming.map(({ label, date, status }) => {
    const dated = date.length === 10
    const day = new Date(date).toLocaleString('ru-RU', {
      day: 'numeric', month: 'long', timeZone: dated ? 'UTC' : timeZone,
      ...(!dated && { hour: '2-digit', minute: '2-digit' }),
    })
    return { label, value: status === 'overdue' ? 'Просрочено · ' + day : day }
  })
  if (rows.length) groups.push({ heading: 'Ближайшее', rows })
  return groups
}
