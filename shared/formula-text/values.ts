import { z } from 'zod'
import { decimalSchema, type Money } from '../fields'
import type { FormulaTree, NamedInput } from '../formula'
import type { FieldMeta } from '../model'
import { fail, quoteName } from './names'
import type { FormulaReader } from './reader'
import type { Comparison } from './syntax'
import type { FormulaRange } from './types'

export type Constant = Extract<FormulaTree<NamedInput>, { op: 'value' }>
const numberText = /^[+\-−]?(?:\d+(?:[.,]\d*)?|[.,]\d+)/u
const fullNumberText = new RegExp(`${numberText.source}$`, 'u')
const currencyText = /^[a-z]{3}(?![\p{L}\p{N}_])/iu
const int32 = { min: -2147483648, max: 2147483647 }

function decimal(text: string) {
  return text.replace('−', '-').replace(/^\+/u, '').replace(',', '.')
    .replace(/^(-?)\./u, (_, sign: string) => `${sign}0.`).replace(/\.$/u, '')
}

function validateDecimal(value: string, range: FormulaRange) {
  if (!decimalSchema.safeParse(value).success) fail(range, 'Укажите число длиной до 256 знаков.')
  return value
}

function percentage(value: string) {
  const negative = value.startsWith('-')
  const [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.')
  const digits = whole!.padStart(3, '0')
  const integer = digits.slice(0, -2).replace(/^0+(?=\d)/u, '')
  return `${negative ? '-' : ''}${integer}.${digits.slice(-2)}${fraction}`
}

export function readConstant(reader: FormulaReader, bare: WeakMap<Constant, number>): Constant | undefined {
  const token = reader.match(numberText)
  if (!token) return
  const percent = reader.accept('%')
  const raw = decimal(token.text)
  const amount = validateDecimal(percent ? percentage(raw) : raw, token)
  const currency = percent ? undefined : reader.match(currencyText)?.text.toUpperCase()
  const possibleUnit = !percent && reader.peek() === '[' ? reader.name() : undefined
  const unit = possibleUnit && reader.takeName(possibleUnit, 'Укажите единицу измерения.').text
  if (unit !== undefined && (!unit.trim() || unit !== unit.trim() || unit.length > 64)) {
    fail(possibleUnit!, 'Укажите единицу измерения длиной до 64 знаков.')
  }
  const integer = !percent && !/[.,]/u.test(token.text) && +amount >= int32.min && +amount <= int32.max
  const value: Constant['value'] = currency ? { amount, currency } : integer ? Number(amount) : amount
  const node: Constant = { op: 'value', value, ...(unit !== undefined && { unit }) }
  if (!percent && !currency && unit === undefined) bare.set(node, token.to)
  return node
}

export function readScale(reader: FormulaReader) {
  const token = reader.match(numberText)
  if (!token || !/^\d+$/u.test(token.text) || Number(token.text) > 12) {
    fail(token ?? reader.point(), 'Укажите от 0 до 12 знаков округления.')
  }
  return Number(token.text)
}

const localizedDecimal = (value: string) => value.replace('.', ',')

export function printMeasurement(value: Money) {
  return `${localizedDecimal(value.amount)} ${value.currency}`
}

export function printConstant(node: Constant) {
  const { value, unit } = node
  const amount = typeof value === 'object' ? printMeasurement(value)
    : typeof value === 'number' ? String(value)
      // Десятичная строка без дробной части и целое число имеют разные типы в движке.
      : localizedDecimal(/[.]/u.test(value) || +value < int32.min || +value > int32.max ? value : `${value}.`)
  return unit === undefined ? amount : `${amount} ${quoteName(unit)}`
}

const date = z.iso.date()
const datetime = z.iso.datetime({ offset: true })
const moneyOperand = new RegExp(`${numberText.source}(?:\\s+([a-z]{3}))?$`, 'iu')

export function readPlainValue(type: FieldMeta['type'], text: string, range: FormulaRange, currency: string): Comparison['value'] {
  switch (type) {
    case 'text': return text
    case 'boolean': {
      const lower = text.toLowerCase()
      if (lower === 'да') return true
      if (lower === 'нет') return false
      return fail(range, 'Укажите «да» или «нет».')
    }
    case 'integer': {
      const value = Number(text.replace('−', '-'))
      if (/^[+\-−]?\d+$/u.test(text) && value >= int32.min && value <= int32.max) return value
      return fail(range, 'Укажите целое число от −2147483648 до 2147483647.')
    }
    case 'decimal': {
      if (fullNumberText.test(text)) return validateDecimal(decimal(text), range)
      return fail(range, 'Укажите число для сравнения.')
    }
    case 'money': {
      const match = moneyOperand.exec(text)
      if (!match) fail(range, 'Укажите денежную сумму для сравнения.')
      const amount = validateDecimal(decimal(match[0].split(/\s/u)[0]!), range)
      if (!match[1] && /^-?0+(?:\.0+)?$/u.test(amount)) return amount
      return { amount, currency: match[1]?.toUpperCase() ?? currency }
    }
    case 'date': {
      if (date.safeParse(text).success) return text
      return fail(range, 'Укажите дату в формате ГГГГ-ММ-ДД.')
    }
    case 'datetime': {
      if (datetime.safeParse(text).success) return text
      return fail(range, 'Укажите дату и время с часовым поясом в формате ISO.')
    }
    default: fail(range, 'Выберите значение из списка.')
  }
}
