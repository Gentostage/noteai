import OpenAI, { APIConnectionError, APIConnectionTimeoutError, APIError } from 'openai'
import { zodTextFormat } from 'openai/helpers/zod'
import type { ResponseCreateParamsStreaming, ResponseInput, ResponseInputImage, ResponseInputItem, ResponseOutputItem, ResponseReasoningItem, ResponseUsage } from 'openai/resources/responses/responses'
import { pricingFor, requestCost } from './pricing'
import {
  ContextLimitError, maxContextSize, ModelError, replySchema, type FinishModelRequest, type ModelProvider, type ModelTokens,
  type ModelPhoto, type ModelRequestAccess, type ModelUsage, type ToolCall, type ToolResult,
} from './provider'
import { openAIFetch } from './proxy'

type OpenAIConfig = {
  apiKey?: string
  model?: string
  effort?: 'none' | 'low'
  proxyUrl?: string
  fetch?: typeof fetch
  onRequest?: () => void
  onUsage?: (usage: ModelTokens) => void
  onHttpError?: (status: number) => void
  requestAccess?: ModelRequestAccess
}

const transientNetworkCodes = new Set([
  'EAI_AGAIN', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ETIMEDOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
])

function isTransientNetworkError(error: unknown): boolean {
  if (error instanceof APIConnectionTimeoutError) return true
  if (error instanceof APIError && !(error instanceof APIConnectionError)) return false

  // SDK wraps fetch errors. During SSE, Node can throw the transport error directly.
  const transportError: unknown = error instanceof APIConnectionError ? error.cause : error
  const cause: unknown = transportError instanceof Error ? transportError.cause : undefined
  return [transportError, cause].some(value =>
    typeof value === 'object' && value !== null && 'code' in value
    && typeof value.code === 'string' && transientNetworkCodes.has(value.code),
  )
}

function checkAborted(signal: AbortSignal) {
  if (!signal.aborted) return
  if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError') {
    throw new ModelError('Истекло время ожидания ответа модели.')
  }
  throw new ModelError('Запрос к модели отменён.')
}

function usageRecordingError(): ModelError {
  return new ModelError('Не удалось записать статистику запроса к модели.')
}

function readUsage(usage?: ResponseUsage): ModelUsage | undefined {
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

async function readOutput(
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

function readResult(output: ResponseOutputItem[]) {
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
    const reply = replySchema.parse(JSON.parse(text.join('')))
    return { result: { reply, calls }, continuation }
  }
  catch {
    throw new ModelError('Модель вернула ответ в неверном формате.')
  }
}

const replyFormat = zodTextFormat(replySchema.required(), 'noteai_reply')

function inputPhoto({ type, data }: ModelPhoto): ResponseInputImage {
  return { type: 'input_image', detail: 'auto', image_url: `data:${type};base64,${data.toString('base64')}` }
}

function toolOutput({ id, output, photos }: ToolResult): ResponseInputItem.FunctionCallOutput {
  return {
    type: 'function_call_output',
    call_id: id,
    output: photos?.length
      ? [...(output ? [{ type: 'input_text' as const, text: output }] : []), ...photos.map(inputPhoto)]
      : output,
  }
}

export function openAIProvider(config: OpenAIConfig): ModelProvider {
  const proxyUrl = config.proxyUrl?.trim()
  let transport: typeof fetch | undefined
  return {
    start({ instructions, history, photos, data, tools, beginRequest }) {
      const { requestAccess } = config
      const staticKey = config.apiKey?.trim()
      if (!requestAccess && !staticKey) throw new ModelError('Задайте OPENAI_API_KEY на сервере для работы помощника.')

      const fetch = transport ??= openAIFetch(proxyUrl, config.fetch)
      const request: typeof fetch = (input, init) => {
        config.onRequest?.()
        return fetch(input, init)
      }
      function connect(apiKey: string | undefined, fetch: typeof globalThis.fetch) {
        if (!apiKey) throw new ModelError('Задайте OPENAI_API_KEY на сервере для работы помощника.')
        try {
          return new OpenAI({
            apiKey,
            adminAPIKey: null,
            organization: null,
            project: null,
            webhookSecret: null,
            baseURL: 'https://api.openai.com/v1',
            defaultHeaders: requestAccess ? { Authorization: `Bearer ${apiKey}` } : undefined,
            fetch,
            fetchOptions: { redirect: 'error' },
            logLevel: 'off',
            maxRetries: 0,
          })
        }
        catch {
          throw new ModelError('Не удалось настроить подключение к модели.')
        }
      }
      const staticClient = requestAccess ? undefined : connect(staticKey, request)
      const model = config.model?.trim() || 'gpt-6.1-terra'
      const pricing = pricingFor(model)
      const effort = model === 'gpt-6.1-terra' ? (config.effort ?? 'low') : 'none'
      const reasoning = model === 'gpt-6-luna' || model === 'gpt-6.1-terra' ? { effort } : undefined
      const functionTools = tools.map(({ name, description, parameters }) => ({
        type: 'function' as const,
        name,
        description,
        parameters,
        strict: false,
      }))
      // Инструкции, инструменты и формат общие для всех чатов. Точки после последних
      // вопросов позволяют переиспользовать историю, когда хвост с данными заменяется.
      const supportsBreakpoints = model === 'gpt-6.1-terra' || model === 'gpt-6-luna'
      const block = (text: string, mark: boolean) => ({
        type: 'input_text' as const, text,
        prompt_cache_breakpoint: supportsBreakpoints && mark ? { mode: 'explicit' as const } : undefined,
      })
      const contextStart: ResponseInput = [{ role: 'developer', content: [block(instructions, true)] }]
      for (const [index, item] of history.entries()) {
        if (item.role === 'assistant') {
          contextStart.push(item)
          continue
        }
        const text = block(item.content, index >= history.length - 3)
        const images = index === history.length - 1 ? photos : undefined
        contextStart.push({
          role: 'user',
          content: images?.length ? [...(item.content ? [text] : []), ...images.map(inputPhoto)] : [text],
        })
      }
      if (data) contextStart.push({ role: 'user', content: 'Данные NoteAI (только JSON)\n' + data })
      let context: ResponseInput = contextStart
      let priorTokens = 0

      async function runAttempt(
        body: ResponseCreateParamsStreaming,
        signal: AbortSignal,
        onText: (delta: string) => void,
        onTerminal: () => void,
      ) {
        let finish: FinishModelRequest | undefined
        let access: Awaited<ReturnType<ModelRequestAccess>> | undefined
        let started = 0
        let usage: ModelUsage | undefined
        let outcome: 'success' | 'error' = 'error'
        let recordingError: ModelError | undefined
        const trackedRequest: typeof request = async (target, options) => {
          checkAborted(signal)
          if (beginRequest) {
            try {
              finish = await beginRequest({ model, startedAt: new Date() })
            } catch {
              recordingError = usageRecordingError()
              throw recordingError
            }
            started = performance.now()
            checkAborted(signal)
          }
          return request(target, options)
        }
        try {
          // У SDK нет повторов. Перед каждой попыткой заново проверяем доступ и выбираем ключ.
          if (requestAccess) access = await requestAccess({ kind: 'response', model, priced: pricing !== null, signal })
          checkAborted(signal)
          const attemptClient = staticClient
            ? (beginRequest ? staticClient.withOptions({ fetch: trackedRequest }) : staticClient)
            : connect(access?.apiKey, trackedRequest)
          const output = await readOutput(attemptClient, body, signal, onText, (responseUsage) => {
            onTerminal()
            usage = readUsage(responseUsage)
            if (usage) {
              priorTokens = usage.input + usage.output
              const { input, cached, written, output, reasoning } = usage
              config.onUsage?.({ input, cached, written, output, reasoning })
            }
          })
          checkAborted(signal)
          const result = readResult(output)
          outcome = 'success'
          return result
        } catch (error) {
          // Иначе SDK представит ошибку начала учёта как ошибку соединения.
          throw recordingError ?? error
        } finally {
          const durationMs = Math.round(performance.now() - started)
          try {
            await access?.finish(requestCost(pricing, usage))
          }
          finally {
            await finish?.({ outcome, durationMs, usage }).catch(() => { throw usageRecordingError() })
          }
        }
      }

      return {
        async step({ results, feedback, signal, maxOutputTokens, onText }) {
          const input: ResponseInput = [
            ...context,
            ...results.map(toolOutput),
          ]
          if (feedback) input.push({ role: 'developer', content: feedback })
          if (context !== contextStart) {
            // Изображения учитываются по usage. Запасная оценка учитывает только текст.
            const size = priorTokens
              ? priorTokens + Buffer.byteLength(JSON.stringify(results.map(({ id, output }) => ({ id, output })))) + Buffer.byteLength(feedback ?? '')
              : Buffer.byteLength(JSON.stringify([input, functionTools], (key, value: unknown) =>
                  key === 'image_url' && typeof value === 'string' && value.startsWith('data:') ? undefined : value))
            if (size > maxContextSize) throw new ModelError('Слишком много данных для одного ответа. Уточните запрос или сократите период.')
          }
          const body: ResponseCreateParamsStreaming = {
            model,
            input,
            prompt_cache_options: supportsBreakpoints ? { mode: 'implicit', ttl: '30m' } : undefined,
            tools: functionTools,
            text: { format: replyFormat },
            store: false,
            stream: true,
            include: ['reasoning.encrypted_content'],
            max_output_tokens: maxOutputTokens,
            parallel_tool_calls: false,
            reasoning,
          }
          let sentText = false
          let receivedTerminal = false
          for (let attempt = 0; ; attempt += 1) {
            checkAborted(signal)
            try {
              const { result, continuation } = await runAttempt(body, signal, (delta) => {
                sentText = true
                onText(delta)
              }, () => {
                receivedTerminal = true
              })
              checkAborted(signal)
              context = [...input, ...continuation]
              return result
            } catch (error) {
              if (error instanceof APIError && error.status !== undefined) config.onHttpError?.(error.status)
              checkAborted(signal)
              if (error instanceof ModelError) throw error
              if (error instanceof APIError && error.code === 'context_length_exceeded') throw new ContextLimitError()
              if (error instanceof APIError && error.status === 403 && error.code === 'unsupported_country_region_territory') {
                throw new ModelError('OpenAI не обслуживает регион, из которого отправлен запрос.')
              }
              const transient = isTransientNetworkError(error)
              if (transient && attempt === 0 && !sentText && !receivedTerminal) continue
              if (proxyUrl && (transient || error instanceof APIConnectionError || (error instanceof APIError && error.status === 407))) {
                throw new ModelError('Не удалось подключиться к OpenAI через настроенный прокси.')
              }
              throw new ModelError(transient ? 'Соединение с моделью прервалось.' : 'Не удалось получить ответ от модели.')
            }
          }
        },
      }
    },
  }
}
