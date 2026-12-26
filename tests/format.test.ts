import { afterEach, expect, it, vi } from 'vitest'
import { formatCell, formatDecimal } from '../shared/format'
import { formatUsd } from '../app/utils/journalFormat'
import { formatTokens } from '../app/utils/chatFormat'

it('показывает цену с двумя значащими цифрами для долей доллара и с центами для крупных сумм', () => {
  expect(formatUsd('0.01749')).toBe('$0,017')
  expect(formatUsd('0.3350000000')).toBe('$0,34')
  expect(formatUsd('1.20')).toBe('$1,20')
  expect(formatUsd('0.000001255')).toBe('$0,0000013')
  expect(formatUsd('0.09999')).toBe('$0,10')
  expect(formatUsd('0.00000000')).toBe('$0,00')
  expect(formatUsd('999999999999999999.995')).toBe('$1\u00a0000\u00a0000\u00a0000\u00a0000\u00a0000\u00a0000,00')
})

it('кратко показывает фактический размер контекста', () => {
  expect(formatTokens(1)).toBe('1 токен')
  expect(formatTokens(32)).toBe('32 токена')
  expect(formatTokens(989)).toBe('989 токенов')
  expect(formatTokens(5989)).toMatch(/^6\sтыс\. токенов$/u)
})

it('форматирует десятичные строки без потери разрядов и без отрицательного нуля', () => {
  expect(formatCell({ amount: '15000.00', currency: 'RUB' }, { type: 'money' })).toBe('15\u00a0000\u00a0₽')
  expect(formatCell('1234.500', { type: 'decimal', unit: 'кг' })).toBe('1\u00a0234,5\u00a0кг')
  expect(formatDecimal('-0000.000')).toBe('0')
  expect(formatDecimal('-0000.0000000000000000010')).toBe('−0,000000000000000001')
  expect(formatDecimal('123456789012345678901.1234567890123456789'))
    .toBe('123\u00a0456\u00a0789\u00a0012\u00a0345\u00a0678\u00a0901,1234567890123456789')
})

afterEach(() => vi.useRealTimers())

it('показывает полный месяц и только чужой год, сохраняя день даты в любом поясе', () => {
  vi.setSystemTime(new Date('2026-12-25T10:00:00Z'))
  const timeZone = 'America/Los_Angeles'
  expect(formatCell('2026-03-02', { type: 'date' }, timeZone)).toBe('2 марта')
  expect(formatCell('2025-12-23', { type: 'date' }, timeZone)).toBe('23 декабря 2025')
  expect(formatCell('2026-03-02T00:00:00Z', { type: 'datetime' }, timeZone)).toBe('1 марта, 16:00')
})

it('определяет сегодня и вчера в часовом поясе пользователя на стыке двух лет', () => {
  vi.setSystemTime(new Date('2026-12-31T21:15:00Z'))
  expect(formatCell('2027-01-01', { type: 'date' }, 'Europe/Moscow')).toBe('Сегодня')
  expect(formatCell('2026-12-31', { type: 'date' }, 'Europe/Moscow')).toBe('Вчера')
  expect(formatCell('2026-12-31', { type: 'date' }, 'America/Los_Angeles')).toBe('Сегодня')
  expect(formatCell('2026-12-31T20:04:00Z', { type: 'datetime' }, 'Europe/Moscow')).toBe('Вчера, 23:04')
})
