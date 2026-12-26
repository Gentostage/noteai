import type { CostTotal } from '../../shared/chat'
import { formatDecimal } from '../../shared/format'

export function formatUsd(cost: string) {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(cost)
  if (!match) return '$' + formatDecimal(cost)
  const whole = match[2]!.replace(/^0+(?=\d)/, '')
  const fraction = match[3] ?? ''
  const firstDigit = fraction.search(/[1-9]/)
  const places = whole === '0' && firstDigit > 0 ? firstDigit + 2 : 2
  const digits = whole + fraction.slice(0, places).padEnd(places, '0')
  const rounded = BigInt(digits) + ((fraction[places] ?? '0') >= '5' ? 1n : 0n)
  const decimal = String(rounded).padStart(places + 1, '0')
  let cents = decimal.slice(-places)
  while (cents.length > 2 && cents.endsWith('0')) cents = cents.slice(0, -1)
  const sign = match[1] && rounded !== 0n ? '−' : ''
  return sign + '$' + formatDecimal(decimal.slice(0, -places)) + ',' + cents
}

export function formatJournalTotal(total?: CostTotal) {
  if (!total) return
  if (total.cost === null) return total.unknown ? 'Цена неизвестна' : undefined
  return formatUsd(total.cost) + (total.unknown ? ' + неизвестно' : '')
}
