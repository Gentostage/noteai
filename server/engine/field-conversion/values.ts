import { z } from 'zod'
import { decimalSchema, moneySchema, type FieldType, type FieldValue } from '../../../shared/fields'
import { dateFromDateTime, dateTimeFromText, dateFromText } from './dates'

type ConversionContext = { timeZone: string, currency?: string, label?: string }
type NumberField = 'integer' | 'decimal' | 'money'

const int32 = z.int32()
const integerPart = /^(?:\d+|\d{1,3}([ \u00a0\u202f])\d{3}(?:\1\d{3})*)$/u
const numberParts = /^([+\-−]?)([\d \u00a0\u202f]*)(?:[.,](\d+))?$/u
const moneyParts = /^(?:([A-Za-z]{3})[ \u00a0\u202f]+)?(.*?)(?:[ \u00a0\u202f]+([A-Za-z]{3}))?$/u

function decimalFromText(text: string, to: NumberField, currency: string | undefined) {
  let number = text
  if (to === 'money') {
    const parts = moneyParts.exec(text)
    if (!parts) return null
    const [, prefix, amount, suffix] = parts
    const given = prefix ?? suffix
    if ((prefix && suffix) || (given && given.toUpperCase() !== currency)) return null
    number = amount!
  }
  const parsed = numberParts.exec(number)
  if (!parsed) return null
  const [, sign, whole, fraction] = parsed
  if (whole ? !integerPart.test(whole) : !fraction) return null
  const digits = whole?.replaceAll(/[ \u00a0\u202f]/gu, '') || '0'
  return (sign === '-' || sign === '−' ? '-' : '') + digits + (fraction ? `.${fraction}` : '')
}

function decimalFrom(value: FieldValue, from: FieldType, to: NumberField, currency: string | undefined) {
  if (from === 'money' && typeof value === 'object' && value) return value.amount
  if (from === 'integer' && int32.safeParse(value).success) return String(value)
  if (typeof value !== 'string') return null
  if (from === 'decimal') return value
  if (from === 'text') return decimalFromText(value.trim(), to, currency)
  return null
}

function integerFromDecimal(amount: string) {
  const [whole, fraction] = amount.split('.')
  if (fraction && /[1-9]/u.test(fraction)) return null
  const integer = Number(whole)
  return int32.safeParse(integer).success ? integer : null
}

function convertNumber(value: FieldValue, from: FieldType, to: NumberField, currency: string | undefined): FieldValue {
  const amount = decimalSchema.safeParse(decimalFrom(value, from, to, currency))
  if (!amount.success) return null
  if (to === 'decimal') return amount.data
  if (to === 'integer') return integerFromDecimal(amount.data)
  const money = moneySchema.safeParse({ amount: amount.data, currency })
  return money.success ? money.data : null
}

function asText(value: Exclude<FieldValue, null>, from: FieldType, label: string | undefined) {
  if (from === 'choice' || from === 'link') return label ?? null
  if (typeof value === 'boolean') return value ? 'да' : 'нет'
  if (typeof value === 'object') return `${value.amount} ${value.currency}`
  return String(value)
}

export function convertValue(value: FieldValue, from: FieldType, to: FieldType, context: ConversionContext): FieldValue {
  if (value === null) return null
  if (to === 'text' || to === 'choice' || to === 'link') return asText(value, from, context.label)
  if (from === to) return value
  if (to === 'integer' || to === 'decimal' || to === 'money') return convertNumber(value, from, to, context.currency)
  if (typeof value !== 'string') return null

  const text = value.trim()
  if (to === 'date') {
    if (from === 'text') return dateFromText(text)
    if (from === 'datetime') return dateFromDateTime(text, context.timeZone)
  }
  if (to === 'datetime' && (from === 'text' || from === 'date')) return dateTimeFromText(text, context.timeZone)
  if (to === 'boolean' && from === 'text') {
    switch (text.toLowerCase()) {
      case 'да': return true
      case 'нет': return false
    }
  }
  return null
}
