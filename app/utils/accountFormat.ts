import type { AccountInfo } from '#shared/accounts'
import { formatDecimal } from '#shared/format'
import { formatUsd } from './journalFormat'

const bytesPerMb = 1024 * 1024
const amount = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })

export function accountSpace(account: AccountInfo) {
  const used = amount.format(account.usedBytes / bytesPerMb)
  return account.quotaMb === null ? `${used} МБ` : `${used} из ${amount.format(account.quotaMb)} МБ`
}

export function accountSpacePercent(account: AccountInfo) {
  return account.quotaMb ? account.usedBytes / (account.quotaMb * bytesPerMb) * 100 : 0
}

export function accountQuotaWarning(account?: AccountInfo) {
  if (!account?.quotaMb) return ''
  const percent = accountSpacePercent(account)
  if (account.usedBytes >= (account.quotaMb + 50) * bytesPerMb) return 'Место закончилось. Сначала освободите место для новых записей, файлов и сообщений.'
  if (percent >= 100) return 'Квота заполнена. Освободите место, чтобы снова загружать файлы.'
  return percent >= 80 ? `Место заканчивается. Занято ${accountSpace(account)}.` : ''
}

export function accountSpending(account: AccountInfo) {
  if (account.incomplete && !/[1-9]/.test(account.spent)) return 'Цена неизвестна'
  const spent = (account.incomplete ? 'от ' : '') + formatUsd(account.spent).slice(1) + '\u00a0$'
  return account.key === 'shared' && account.monthlyLimit ? `${spent} из ${formatDecimal(account.monthlyLimit)}\u00a0$` : spent
}

export function accountModelKey(account: AccountInfo) {
  if (account.key === 'own') return account.keySuffix ? `Свой · ••••${account.keySuffix}` : 'Свой ключ'
  if (account.key === 'shared') return `Общий, ${accountSpending(account)}`
  return 'Без ключа'
}
