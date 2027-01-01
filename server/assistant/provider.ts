import { z } from 'zod'
import { chatTargetKinds, maxChatTargets, replyKinds } from '../../shared/chat'
import { helpTargetSlug, maxHelpTargetSlug } from '../../shared/help'

const targetSchema = z.strictObject({
  kind: z.enum(chatTargetKinds), id: z.string(), open: z.boolean(),
})
export const replySchema = z.strictObject({
  kind: z.enum(replyKinds), text: z.string(),
  transitions: z.array(z.strictObject({ sectionId: z.string().nullable(), draft: z.string() })).optional(),
  targets: z.array(targetSchema).optional(),
})
export type ModelTarget = z.infer<typeof targetSchema>
export type ModelReply = z.infer<typeof replySchema>

const targetIds = {
  entry: z.uuid().toLowerCase(),
  section: z.uuid().toLowerCase(),
  collection: z.uuid().toLowerCase(),
  help: z.string().max(maxHelpTargetSlug).regex(helpTargetSlug),
  roadmap: z.literal('roadmap'),
}

export function modelTargets(input: unknown): ModelTarget[] {
  if (!Array.isArray(input)) return []
  const targets = new Map<string, ModelTarget>()
  for (const raw of input) {
    const parsed = targetSchema.safeParse(raw)
    if (!parsed.success) continue
    const { kind } = parsed.data
    const id = targetIds[kind].safeParse(parsed.data.id)
    if (!id.success) continue
    const key = kind + '/' + id.data
    const open = kind !== 'help' && kind !== 'roadmap' && input.length === 1 && parsed.data.open
    if (!targets.has(key)) targets.set(key, { kind, id: id.data, open })
    if (targets.size === maxChatTargets) break
  }
  return [...targets.values()]
}

export function cleanReplyTargets(input: unknown) {
  if (typeof input !== 'object' || input === null || !('targets' in input)) return input
  return { ...input, targets: modelTargets(input.targets) }
}

export type ToolSpec = { name: string, description: string, parameters: Record<string, unknown> }
export type ToolCall = { id: string, name: string, arguments: string }
export type ModelPhoto = { type: string, data: Buffer }
export type ToolResult = { id: string, output: string, photos?: ModelPhoto[] }

export type ModelTokens = { input: number, cached: number, written: number, output: number, reasoning: number }
export type ModelUsage = ModelTokens & { written30m: number, written12h: number }
export type FinishModelRequest = (result: {
  outcome: 'success' | 'error'
  durationMs: number
  usage?: ModelUsage
}) => Promise<void>

export type ModelAccessInput = { model: string, signal: AbortSignal } & (
  | { kind: 'response', priced: boolean }
  | { kind: 'transcription', cost: string | null }
)

export type ModelRequestAccess = (request: ModelAccessInput) => Promise<{
  apiKey: string
  finish(cost: string | null): Promise<void>
}>

export type ModelInput = {
  instructions: string
  data: string
  history: { role: 'user' | 'assistant', content: string }[]
  /** Фото последнего сообщения пользователя, которое завершает историю текущего хода. */
  photos?: ModelPhoto[]
  tools: ToolSpec[]
  beginRequest?: (request: { model: string, startedAt: Date }) => Promise<FinishModelRequest>
}

export type ModelStep = {
  results: ToolResult[]
  feedback?: string
  signal: AbortSignal
  maxOutputTokens: number
  /** Непроверенные фрагменты потока нужны только для ограничения размера. */
  onText: (delta: string) => void
}

export interface ModelProvider {
  start(input: ModelInput): {
    step(request: ModelStep): Promise<{ reply?: ModelReply, calls: ToolCall[] }>
  }
}

/** Только безопасные сообщения для пользователя. Ответ и исключения SDK остаются внутри адаптера. */
export class ModelError extends Error {}

export type ModelAccessCode = 'MODEL_ACCESS_DISABLED' | 'MODEL_KEY_REQUIRED' | 'MODEL_KEY_UNAVAILABLE'
  | 'MODEL_ACCESS_UNAVAILABLE' | 'MODEL_SPEND_LIMIT' | 'MODEL_PRICE_UNKNOWN'

export class ModelAccessError extends ModelError {
  constructor(readonly code: ModelAccessCode, message: string) {
    super(message)
  }
}

export class ContextLimitError extends ModelError {
  constructor() {
    super('Достигнут предел размера чата. Начните новый чат и повторите запрос. История сохранена.')
  }
}

// Запас до тарифа Long на служебные токены, формат ответа и инструменты.
export const maxContextSize = 224_000
