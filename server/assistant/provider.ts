import { z } from 'zod'
import { replyKinds } from '../../shared/chat'

export const replySchema = z.strictObject({
  kind: z.enum(replyKinds), text: z.string(),
  transitions: z.array(z.strictObject({ sectionId: z.string().nullable(), draft: z.string() })).optional(),
})
export type ModelReply = z.infer<typeof replySchema>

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

export type ModelRequestAccess = (request: {
  kind: 'response' | 'transcription'
  model: string
  priced: boolean
  signal: AbortSignal
}) => Promise<{ apiKey: string, finish(cost: string | null): Promise<void> }>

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
