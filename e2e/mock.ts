import { randomUUID } from 'node:crypto'
import type { ResponseInput, ResponseOutputItem } from 'openai/resources/responses/responses'
import type { ModelProvider } from '../server/assistant/provider'
import { png } from '../tests/image-fixtures'
import { reconnectPhrase, reconnectPrefix, sportProvider } from '../tests/fixtures/sport'
import { chatHighlightSession } from './chat-highlight-scenario'
import { chatSession, heldNotePhrase, heldPhrase, parallelPhrase } from './chat-scenario'
import { computedPhrase, computedSession, passBalancePhrase, passBalanceSession } from './computed-scenario'
import { journalQuestion, journalRecord, journalSession } from './journal-scenario'
import { draftStarted, modelKey, photoPhrase, releaseResponse } from './model-config'
import { ruleSuggestionSession } from './rules-scenario'
import { formulaWidgetPhrase, formulaWidgetSession, gymWidgetPhrase, gymWidgetSession } from './widget-scenario'

const provider = sportProvider()
const sessions = new Map<string, ReturnType<ModelProvider['start']>>()
const release = Promise.withResolvers<undefined>()

// Закрываем соединения с тестовой БД, даже если процесс Playwright внезапно исчез.
process.once('disconnect', () => process.exit())
process.on('message', (message) => {
  if (message === releaseResponse) release.resolve(undefined)
})

type Frame = { type: string, [key: string]: unknown }

const usage = {
  input_tokens: 10_000,
  input_tokens_details: {
    cached_tokens: 8_000,
    cache_write_tokens: 1_000,
    cache_write_tokens_details: { ttl_30m_tokens: 600, ttl_12h_tokens: 400 },
  },
  output_tokens: 500,
  output_tokens_details: { reasoning_tokens: 100 },
  total_tokens: 10_500,
}

function sse(output: ResponseOutputItem, frames: Frame[], continuation?: { wait: Promise<void>, frames: Frame[] }) {
  const id = 'resp_' + randomUUID()
  const encoder = new TextEncoder()
  let sequence = 0
  let canceled = false
  const body = new ReadableStream({
    start(controller) {
      function emit(event: Frame) {
        const data = JSON.stringify({ ...event, sequence_number: sequence++ })
        controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${data}\n\n`))
      }
      emit({ type: 'response.created', response: { id, status: 'in_progress', output: [] } })
      for (const event of frames) emit(event)
      function finish() {
        if (canceled) return
        for (const event of continuation?.frames ?? []) emit(event)
        emit({ type: 'response.output_item.done', output_index: 0, item: output })
        emit({ type: 'response.completed', response: { id, status: 'completed', output: [output], usage } })
        controller.close()
      }
      if (continuation) {
        // Первая дельта уже ушла серверу, но итоговый ответ ещё не проверен.
        process.send?.(draftStarted)
        void continuation.wait.then(finish)
      } else {
        finish()
      }
    },
    cancel() {
      canceled = true
    },
  })
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
}

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init)
  if (request.method !== 'POST'
    || request.headers.get('authorization') !== `Bearer ${modelKey}`) {
    throw new Error('Playwright запрещает сетевые запросы модели')
  }
  if (request.url === 'https://api.openai.com/v1/audio/transcriptions') {
    const form = await request.formData()
    const file = form.get('file')
    if (!(file instanceof File) || file.type !== 'audio/wav' || file.size <= 44) throw new Error('В диктовке нет звука')
    return Response.json({ text: parallelPhrase })
  }
  if (request.url !== 'https://api.openai.com/v1/responses') throw new Error('Неожиданный адрес модели')
  const body: unknown = await request.json()
  if (typeof body !== 'object' || body === null || !('input' in body) || !Array.isArray(body.input)
    || !('stream' in body) || body.stream !== true) {
    throw new Error('Playwright ожидал потоковый запрос Responses API')
  }
  const items = body.input as ResponseInput
  // Текущая фраза помечена отдельно от добавленного после неё пользовательского
  // блока с динамическими данными NoteAI.
  const user = items.findLast(item => 'role' in item && item.role === 'user' && 'content' in item && Array.isArray(item.content))
  if (!user || !('content' in user) || !Array.isArray(user.content)) {
    throw new Error('В запросе модели нет пользовательской фразы')
  }
  const phrase = user.content.map(part => part.type === 'input_text' ? part.text : '').join('')
  if (!phrase) throw new Error('В запросе модели пустая пользовательская фраза')
  if (phrase === photoPhrase && !user.content.some(part =>
    part.type === 'input_image' && part.image_url === `data:image/png;base64,${png().toString('base64')}`)) {
    throw new Error('Подставная модель не получила выбранный снимок')
  }
  const last = items.findLast(item =>
    item.type === 'function_call_output' && typeof item.call_id === 'string' && sessions.has(item.call_id),
  )
  const results = last?.type === 'function_call_output' && typeof last.call_id === 'string' && typeof last.output === 'string'
    ? [{ id: last.call_id, output: last.output }]
    : []
  const result = results[0]
  const session = result ? sessions.get(result.id) : startSession(phrase, items)
  if (!session) throw new Error('Не найден вызов инструмента из запроса модели')
  if (result) sessions.delete(result.id)
  const step = await session.step({ results, signal: request.signal, maxOutputTokens: 4096, onText() {} })
  const call = step.calls[0]
  if (call) {
    sessions.set(call.id, session)
    const item = {
      type: 'function_call' as const, id: 'fc_' + call.id, call_id: call.id,
      name: call.name, arguments: call.arguments, status: 'completed' as const,
    }
    const split = Math.ceil(call.arguments.length / 2)
    return sse(item, [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
      ...[call.arguments.slice(0, split), call.arguments.slice(split)].map(delta => ({
        type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta,
      })),
      { type: 'response.function_call_arguments.done', item_id: item.id, output_index: 0, arguments: call.arguments, name: call.name },
    ])
  }
  if (!step.reply) throw new Error('В примере нет итогового ответа')
  const raw = JSON.stringify({ transitions: [], ...step.reply })
  const split = phrase === reconnectPhrase ? raw.indexOf(reconnectPrefix) + reconnectPrefix.length : Math.ceil(raw.length / 2)
  const text = { type: 'output_text' as const, annotations: [], logprobs: [], text: raw }
  const message = {
    type: 'message' as const, id: 'msg_' + randomUUID(), role: 'assistant' as const,
    status: 'completed' as const, content: [text],
  }
  const part = { item_id: message.id, output_index: 0, content_index: 0 }
  const prefix = [
    { type: 'response.output_item.added', output_index: 0, item: { ...message, content: [], status: 'in_progress' } },
    { type: 'response.content_part.added', ...part, part: { ...text, text: '' } },
    { type: 'response.output_text.delta', ...part, delta: raw.slice(0, split), logprobs: [] },
  ]
  const suffix = [
    { type: 'response.output_text.delta', ...part, delta: raw.slice(split), logprobs: [] },
    { type: 'response.output_text.done', ...part, text: raw, logprobs: [] },
    { type: 'response.content_part.done', ...part, part: text },
  ]
  return phrase === reconnectPhrase || phrase === heldPhrase || phrase === heldNotePhrase
    ? sse(message, prefix, { wait: release.promise, frames: suffix })
    : sse(message, [...prefix, ...suffix])
}

function confirmProposalSession(items: ResponseInput): ReturnType<ModelProvider['start']> {
  const prefix = 'Данные NoteAI (только JSON)\n'
  for (const item of items) {
    if (!('role' in item) || item.role !== 'user' || !('content' in item)
      || typeof item.content !== 'string' || !item.content.startsWith(prefix)) continue
    const { proposalId } = JSON.parse(item.content.slice(prefix.length)) as { proposalId?: string }
    if (!proposalId) break
    return {
      async step() {
        return { calls: [{ id: randomUUID(), name: 'confirmProposal', arguments: JSON.stringify({ proposalId }) }] }
      },
    }
  }
  throw new Error('В данных NoteAI нет proposalId для подтверждения')
}

function startSession(phrase: string, items: ResponseInput) {
  if (phrase === 'Как прошла неделя?') {
    return {
      async step({ results }) {
        const data = results.length && JSON.parse(results[0]!.output)
        if (data?.period === 'week') {
          if (data.sections[0]?.count !== 3) throw new Error('В итогах нет данных за неделю')
          return { calls: [], reply: { kind: 'answer', text: 'Недельная цель выполнена. Дальше — читка новой пьесы.' } }
        }
        const period = results.length ? 'week' : 'day'
        return { calls: [{ id: randomUUID(), name: 'periodSummary', arguments: JSON.stringify({ period, previous: true }) }] }
      },
    } satisfies ReturnType<ModelProvider['start']>
  }
  if (phrase === 'Создай заметку о выставке и дело внутри') {
    const commands = [
      { op: 'create', title: 'Выставка миниатюр', ref: 'show' },
      { op: 'create', title: 'Сверить афиши', parentId: '$show', done: false },
    ]
    return {
      async step({ results }) {
        return results.length
          ? { calls: [], reply: { kind: 'saved', text: 'Добавил выставку и дело внутри.' } }
          : { calls: [{ id: randomUUID(), name: 'changeEntries', arguments: JSON.stringify({ commands }) }] }
      },
    } satisfies ReturnType<ModelProvider['start']>
  }
  if (phrase === 'Запиши заметку «Схема подсветки»: Проверить лампы перед открытием.') {
    return {
      async step({ results }) {
        return results.length
          ? { calls: [], reply: { kind: 'saved', text: 'Записал схему подсветки.' } }
          : { calls: [{ id: randomUUID(), name: 'changeEntries', arguments: JSON.stringify({
            commands: [{ op: 'create', area: 'notes', title: 'Схема подсветки', body: 'Проверить лампы перед открытием.' }],
          }) }] }
      },
    } satisfies ReturnType<ModelProvider['start']>
  }
  if (phrase === 'да' || phrase === 'ага') return confirmProposalSession(items)
  if (phrase === computedPhrase) return computedSession()
  if (phrase === passBalancePhrase) return passBalanceSession()
  if (phrase === photoPhrase) return journalSession(journalRecord)
  if (phrase === journalRecord || phrase === journalQuestion) return journalSession(phrase)
  if (phrase === gymWidgetPhrase) return gymWidgetSession()
  if (phrase === formulaWidgetPhrase) return formulaWidgetSession()
  return chatHighlightSession(phrase) ?? ruleSuggestionSession(phrase) ?? chatSession(phrase)
    ?? provider.start({ history: [{ role: 'user', content: phrase }], instructions: '', data: '', tools: [] })
}
