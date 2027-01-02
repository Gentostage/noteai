import { describe, expect, it } from 'vitest'
import { convertValue } from '../server/engine/field-conversion/values'
import type { FieldType, FieldValue } from '../shared/fields'

const moscow = { timeZone: 'Europe/Moscow' }
const rubles = { ...moscow, currency: 'RUB' }

describe('Смена вида столбца: текст и названия', () => {
  const examples: { from: FieldType, value: FieldValue, expected: string, label?: string }[] = [
    { from: 'text', value: ' Запись ', expected: ' Запись ' },
    { from: 'integer', value: 42, expected: '42' },
    { from: 'decimal', value: '-9007199254740993.010000000000001', expected: '-9007199254740993.010000000000001' },
    { from: 'money', value: { amount: '9007199254740993.0050', currency: 'USD' }, expected: '9007199254740993.0050 USD' },
    { from: 'boolean', value: true, expected: 'да' },
    { from: 'boolean', value: false, expected: 'нет' },
    { from: 'date', value: '2024-02-29', expected: '2024-02-29' },
    { from: 'datetime', value: '2024-02-29T23:59:59.123456Z', expected: '2024-02-29T23:59:59.123456Z' },
    { from: 'choice', value: '7c1af908-5b63-4289-b1fa-047b2c95ff36', label: 'Вариант', expected: 'Вариант' },
    { from: 'link', value: '44367563-c9df-4089-bdc9-c7fc52f8af30', label: 'Запись по ссылке', expected: 'Запись по ссылке' },
  ]
  const targets = ['text', 'choice', 'link'] as const
  it.each(examples.flatMap(example => targets.map(to => ({ ...example, to }))))('$from → $to', ({ from, to, value, label, expected }) => {
    expect(convertValue(value, from, to, { ...moscow, label })).toBe(expected)
  })

  it('оставляет недоступные названия и пустые значения пустыми', () => {
    expect(convertValue('44367563-c9df-4089-bdc9-c7fc52f8af30', 'link', 'text', moscow)).toBeNull()
    expect(convertValue(null, 'choice', 'link', { ...moscow, label: 'Вариант' })).toBeNull()
    expect(convertValue(null, 'decimal', 'money', rubles)).toBeNull()
  })
})

describe('Смена вида столбца: числа и деньги', () => {
  const examples: { from: FieldType, to: FieldType, value: FieldValue, expected: FieldValue }[] = [
    { from: 'text', to: 'integer', value: ' −2 147 483 648,00 ', expected: -2147483648 },
    { from: 'text', to: 'decimal', value: '+1\u00a0234\u00a0567,012300', expected: '1234567.012300' },
    { from: 'text', to: 'decimal', value: '−123\u202f456.0', expected: '-123456.0' },
    { from: 'text', to: 'decimal', value: ',50', expected: '0.50' },
    { from: 'text', to: 'decimal', value: '1,234', expected: '1.234' },
    { from: 'text', to: 'money', value: '9007199254740993,001000000000001', expected: { amount: '9007199254740993.001000000000001', currency: 'RUB' } },
    { from: 'text', to: 'money', value: '+1 000,500 rub', expected: { amount: '1000.500', currency: 'RUB' } },
    { from: 'text', to: 'money', value: 'RUB -10.12500', expected: { amount: '-10.12500', currency: 'RUB' } },
    { from: 'integer', to: 'decimal', value: -7, expected: '-7' },
    { from: 'integer', to: 'money', value: 7, expected: { amount: '7', currency: 'RUB' } },
    { from: 'decimal', to: 'integer', value: '2147483647.000', expected: 2147483647 },
    { from: 'decimal', to: 'money', value: '9007199254740993.0010000', expected: { amount: '9007199254740993.0010000', currency: 'RUB' } },
    { from: 'money', to: 'integer', value: { amount: '12.00', currency: 'USD' }, expected: 12 },
    { from: 'money', to: 'decimal', value: { amount: '-9007199254740993.0010000', currency: 'USD' }, expected: '-9007199254740993.0010000' },
  ]
  it.each(examples)('$from → $to, $value', ({ from, to, value, expected }) => {
    expect(convertValue(value, from, to, rubles)).toEqual(expected)
  })

  it.each(['', ' \t ', '12 34', '1  234', '1 234\u202f567', '2\t345', '1,234.56', '1.234,56', '1,2,3', '1 234,5 6', '123,', '1e3', '--1'])(
    'оставляет непереводимым число %j', (text) => {
      expect(convertValue(text, 'text', 'decimal', rubles)).toBeNull()
    },
  )

  it.each(['2147483648.00', '-2147483649', '0.000000000000000000001', '-7.50'])('не округляет %s до целого', (value) => {
    expect(convertValue(value, 'decimal', 'integer', moscow)).toBeNull()
  })

  it('сверяет код явно указанной валюты и требует валюту для нового денежного столбца', () => {
    for (const value of ['180 USD', 'USD 180', 'RUB 180 RUB', '180 ₽', '180 RUB!']) {
      expect(convertValue(value, 'text', 'money', rubles)).toBeNull()
    }
    expect(convertValue('180 RUB', 'text', 'money', moscow)).toBeNull()
    expect(convertValue('180', 'text', 'money', { ...moscow, currency: 'XYZW' })).toBeNull()
    expect(convertValue(180, 'integer', 'money', moscow)).toBeNull()
  })

  it('принимает «да» и «нет» без учёта регистра', () => {
    expect(convertValue(' ДА ', 'text', 'boolean', moscow)).toBe(true)
    expect(convertValue('Нет', 'text', 'boolean', moscow)).toBe(false)
    for (const value of ['1', 'true', 'не знаю', ' ']) {
      expect(convertValue(value, 'text', 'boolean', moscow)).toBeNull()
    }
    expect(convertValue(true, 'boolean', 'integer', moscow)).toBeNull()
    expect(convertValue('2024-02-29', 'date', 'decimal', moscow)).toBeNull()
  })
})

describe('Смена вида столбца: даты', () => {
  it.each(['2024-02-29', '29.02.2024'])('переводит дату %s в дату и в полночь часового пояса', (value) => {
    expect(convertValue(value, 'text', 'date', moscow)).toBe('2024-02-29')
    expect(convertValue(value, 'text', 'datetime', moscow)).toBe('2024-02-28T21:00:00.000Z')
  })

  it('переводит дату и время по часовому поясу аккаунта', () => {
    expect(convertValue('2024-02-29', 'date', 'datetime', moscow)).toBe('2024-02-28T21:00:00.000Z')
    expect(convertValue('2024-02-29T23:00:00.123456Z', 'datetime', 'date', moscow)).toBe('2024-03-01')
    expect(convertValue('2024-02-29T04:04', 'text', 'datetime', moscow)).toBe('2024-02-29T01:04:00.000Z')
    expect(convertValue('29.02.2024 07:04:05.001234', 'text', 'datetime', moscow)).toBe('2024-02-29T04:04:05.001234Z')
  })

  it('учитывает явно указанное смещение и сохраняет дробную часть при пересечении полуночи', () => {
    expect(convertValue('2024-02-29T00:00:00.000009+03:30', 'text', 'datetime', moscow)).toBe('2024-02-28T20:30:00.000009Z')
    expect(convertValue('2024-02-29T00:00:00.000001-00:30', 'text', 'datetime', moscow)).toBe('2024-02-29T00:30:00.000001Z')
    expect(convertValue('29.02.2024 00:00:00.1 Z', 'text', 'datetime', moscow)).toBe('2024-02-29T00:00:00.1Z')
  })

  it.each(['2023-02-29', '31.04.2024', '01.00.2024', '0000-01-01', '2024-02-00', '02/03/2024'])(
    'отклоняет недопустимую или неоднозначную дату %s', (value) => {
      expect(convertValue(value, 'text', 'date', moscow)).toBeNull()
      expect(convertValue(value, 'text', 'datetime', moscow)).toBeNull()
    },
  )

  it.each([
    '2023-02-29T00:00:00Z', '2024-02-29T24:00:00Z', '2024-02-29T00:00:60Z', '2024-02-29T00:00:00+24:00',
    '2024-02-29T00:00:00-03:60', '2024-02-29T00:00:00.1234567Z', '2024-02-29T00:00:00 MSK', '0001-01-01T00:00:00+01:00',
  ])('отклоняет недопустимый момент %s', (value) => {
    expect(convertValue(value, 'text', 'datetime', moscow)).toBeNull()
  })

  it('отклоняет пропущенное и неоднозначное местное время и принимает момент с явным смещением', () => {
    const berlin = { timeZone: 'Europe/Berlin' }
    expect(convertValue('31.03.2024 02:30', 'text', 'datetime', berlin)).toBeNull()
    expect(convertValue('27.10.2024 02:30', 'text', 'datetime', berlin)).toBeNull()
    expect(convertValue('27.10.2024 02:30+02:00', 'text', 'datetime', berlin)).toBe('2024-10-27T00:30:00.000Z')
    expect(convertValue('2011-12-30', 'date', 'datetime', { timeZone: 'Pacific/Apia' })).toBeNull()
  })
})
