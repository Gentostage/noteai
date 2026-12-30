import type OpenAI from 'openai'
import type {
  ResponseCreateParamsStreaming, ResponseInput, ResponseOutputItem, ResponseReasoningItem, ResponseUsage,
} from 'openai/resources/responses/responses'
import { cleanReplyTargets, ModelError, replySchema, type ModelUsage, type ToolCall } from './provider'

export function checkAborted(signal: AbortSignal) {
  if (!signal.aborted) return
  if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError') {
    throw new ModelError('Истекло время ожидания ответа модели.')
  }
  throw new ModelError('Запрос к модели отменён.')
}

export function readUsage(usage?: ResponseUsage): ModelUsage | undefined {
  if (!usage) return undefined
  const details = usage.input_tokens_details
  const writes = details?.cache_write_tokens_details
  const written12h = writes?.ttl_12h_tokens ?? 0
  const written = details?.cache_write_tokens ?? ((writes?.ttl_30m_tokens ?? 0) + written12h)
  const tokens = {
    input: usage.input_tokens,
    cached: details?.cached_tokens ?? 0,
    written,
    written30m: writes?.ttl_30m_tokens ?? (written - written12h),
    written12h,
    output: usage.output_tokens,
    reasoning: usage.output_tokens_details?.reasoning_tokens ?? 0,
  }
  if (Object.values(tokens).every(count => Number.isInteger(count) && count >= 0 && count <= 2_147_483_647)) {
    return tokens
  }
}

export async function readOutput(
  client: OpenAI,
  body: ResponseCreateParamsStreaming,
  signal: AbortSignal,
  onText: (delta: string) => void,
  onTerminal: (usage?: ResponseUsage) => void,
): Promise<ResponseOutputItem[]> {
  const stream = await client.responses.create(body, { signal })
  const completedReasoning = new Map<string, ResponseReasoningItem>()
  let refused = false
  try {
    for await (const event of stream) {
      if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
        onTerminal(event.response.usage)
        if (refused) break
      }
      checkAborted(signal)
      switch (event.type) {
        case 'response.output_text.delta':
          if (!refused && event.delta) onText(event.delta)
          break
        case 'response.output_item.done':
          if (event.item.type === 'reasoning' && event.item.encrypted_content) {
            completedReasoning.set(event.item.id, event.item)
          }
          break
        case 'response.refusal.delta':
        case 'response.refusal.done':
          refused = true
          break
        case 'response.incomplete':
          if (event.response.incomplete_details?.reason === 'max_output_tokens') {
            throw new ModelError('Ответ модели достиг лимита токенов.')
          }
          throw new ModelError('Модель не завершила ответ.')
        case 'response.failed':
        case 'error':
          throw new ModelError('Не удалось получить ответ от модели.')
        case 'response.completed':
          if (event.response.status && event.response.status !== 'completed') {
            throw new ModelError('Модель не завершила ответ.')
          }
          return event.response.output.map(item =>
            item.type === 'reasoning' ? (completedReasoning.get(item.id) ?? item) : item,
          )
      }
    }
  } catch (error) {
    if (!refused) throw error
  }
  checkAborted(signal)
  if (refused) throw new ModelError('Модель отказалась отвечать.')
  throw new ModelError('Поток ответа модели прервался.')
}

export function readResult(output: ResponseOutputItem[]) {
  const text: string[] = []
  const calls: ToolCall[] = []
  const continuation: ResponseInput = []
  for (const item of output) {
    if (item.type !== 'function_call' && item.type !== 'message' && item.type !== 'reasoning') {
      throw new ModelError('Модель вернула неподдерживаемый тип результата.')
    }
    if (item.status === 'in_progress' || item.status === 'incomplete') {
      throw new ModelError('Модель не завершила ответ.')
    }
    if (item.type === 'function_call') {
      calls.push({ id: item.call_id, name: item.name, arguments: item.arguments })
    } else if (item.type === 'message') {
      for (const part of item.content) {
        if (part.type === 'refusal') throw new ModelError('Модель отказалась отвечать.')
        if (part.type === 'output_text') text.push(part.text)
      }
    }
    continuation.push(item)
  }
  // Текст рядом с вызовом инструмента не является итогом хода.
  if (calls.length) return { result: { calls }, continuation }
  try {
    const reply = replySchema.parse(cleanReplyTargets(JSON.parse(text.join(''))))
    return { result: { reply, calls }, continuation }
  }
  catch {
    throw new ModelError('Модель вернула ответ в неверном формате.')
  }
}
