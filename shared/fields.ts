import { z } from 'zod'

export const fieldTypeNames = [
  'text', 'integer', 'decimal', 'money', 'boolean', 'date', 'datetime', 'choice', 'link',
] as const
export const fieldTypeSchema = z.enum(fieldTypeNames)
export type FieldType = z.infer<typeof fieldTypeSchema>

export const fieldTypeLabels: Record<FieldType, string> = {
  text: 'Текст', decimal: 'Число', integer: 'Целое число', money: 'Деньги',
  date: 'Дата', datetime: 'Дата и время', boolean: 'Да или нет', choice: 'Список', link: 'Связь с таблицей',
}

export const aggregateNames = ['count', 'sum', 'avg', 'min', 'max'] as const
export const aggregateSchema = z.enum(aggregateNames)
export type Aggregate = z.infer<typeof aggregateSchema>
export const arithmeticOp = z.enum(['add', 'subtract', 'multiply', 'divide'])
export type ArithmeticOp = z.infer<typeof arithmeticOp>

export const decimalSchema = z.string().max(256).regex(/^-?\d+(?:\.\d+)?$/, 'Нужно десятичное число строкой')
export const moneySchema = z.strictObject({
  amount: decimalSchema,
  currency: z.string().regex(/^[A-Z]{3}$/, 'Нужен трёхбуквенный код валюты'),
})
export type Money = z.infer<typeof moneySchema>
export const valueSchema = z.union([z.string(), z.int32(), z.boolean(), moneySchema, z.null()])
export type FieldValue = z.infer<typeof valueSchema>
