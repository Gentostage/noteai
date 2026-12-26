import { z } from 'zod'

export type RuleItem = {
  ruleId: string
  title: string
  text: string
  sectionId: string | null
  enabled: boolean
  version: number
  createdBy: 'user' | 'ai'
}

export type RuleSuggestion = {
  title: string
  text: string
  sectionId: string | null
  enabled: boolean
  status: 'pending' | 'accepted' | 'declined'
}

export const ruleTitleSchema = z.string().trim().min(1).max(100)
export const ruleTextSchema = z.string().refine(text => text.trim().length > 0 && Array.from(text).length <= 1000, {
  message: 'Для учитываемой записи в памяти нужен непустой текст до 1 000 символов.',
})
const ruleId = z.uuid().toLowerCase()
const expectedVersion = z.int().positive()

export const rememberRuleSchema = z.strictObject({
  text: ruleTextSchema,
  title: ruleTitleSchema.optional(),
  sectionId: z.uuid().toLowerCase().nullable().optional(),
})

export const updateRuleSchema = z.strictObject({
  ruleId, expectedVersion,
  title: ruleTitleSchema.optional(),
  text: ruleTextSchema.optional(),
  enabled: z.boolean().optional(),
}).refine(({ title, text, enabled }) => title !== undefined || text !== undefined || enabled !== undefined, {
  message: 'Укажите хотя бы одно изменение записи в памяти.',
})

export const forgetRuleSchema = z.strictObject({ ruleId, expectedVersion: expectedVersion.optional() })
export const ruleSchema = z.union([rememberRuleSchema, updateRuleSchema, forgetRuleSchema])
