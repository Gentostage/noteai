import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openAIProvider } from '../server/assistant/openai'
import { ModelError, type ModelInput, type ModelPhoto } from '../server/assistant/provider'
import { specs } from '../server/assistant/tools'
import { jpeg, png, pngChunk, uint32 } from './image-fixtures'

const fakeKey = 'test-key-not-for-network'
const modelInput: ModelInput = {
  instructions: 'Вызывай инструменты приложения.',
  data: '{"catalog":{"schemaVersion":8}}',
  history: [{ role: 'user', content: 'Покажи тренировки.' }],
  tools: [{
    name: 'catalog',
    description: 'Возвращает каталог',
    parameters: { type: 'object', properties: { filter: { type: 'string' } } },
  }],
}
const prefix = [
  { role: 'developer', content: [{ type: 'input_text', text: modelInput.instructions, prompt_cache_breakpoint: { mode: 'explicit' } }] },
  { role: 'user', content: [{ type: 'input_text', text: modelInput.history[0]!.content, prompt_cache_breakpoint: { mode: 'explicit' } }] },
  { role: 'user', content: 'Данные NoteAI (только JSON)\n' + modelInput.data },
]
const call = {
  type: 'function_call', id: 'fc_test', call_id: 'call_test', name: 'catalog', arguments: '{}', status: 'completed',
}
const reasoning = { type: 'reasoning', id: 'rs_test', summary: [], encrypted_content: 'encrypted-test-context' }
const reply = { kind: 'answer', text: 'Тренировок пока нет.' }
const textPart = { type: 'output_text', annotations: [], text: JSON.stringify(reply) }
const message = { type: 'message', id: 'msg_test', role: 'assistant', status: 'completed', content: [textPart] }
const usage = {
  input_tokens: 80, input_tokens_details: { cached_tokens: 64, cache_write_tokens: 8 },
  output_tokens: 20, output_tokens_details: { reasoning_tokens: 15 }, total_tokens: 100,
}
const countedTokens = { input: 80, cached: 64, written: 8, output: 20, reasoning: 15 }

type Event = { type: string, [key: string]: unknown }

function completed(...output: object[]): Event {
  return { type: 'response.completed', response: { status: 'completed', output } }
}

function delta(text: string): Event {
  return { type: 'response.output_text.delta', delta: text }
}

function frame(event: Event) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

function sse(...events: Event[]) {
  return new Response(events.map(frame).join(''), { headers: { 'Content-Type': 'text/event-stream' } })
}

function connectionReset() {
  const cause = Object.assign(new Error('Служебное сообщение транспорта'), { code: 'ECONNRESET' })
  return new TypeError('fetch failed', { cause })
}

function interrupted(...events: Event[]) {
  // The reader sees each event before the next read fails, as with a socket reset.
  const body = new ReadableStream({
    pull(controller) {
      const event = events.shift()
      if (event) controller.enqueue(new TextEncoder().encode(frame(event)))
      else controller.error(connectionReset())
    },
  }, { highWaterMark: 0 })
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
}

function start(fetch: typeof globalThis.fetch, config: Omit<Parameters<typeof openAIProvider>[0], 'apiKey' | 'fetch'> = {}) {
  return openAIProvider({ apiKey: fakeKey, fetch, ...config }).start(modelInput)
}

function stepInput() {
  return { results: [], signal: new AbortController().signal, maxOutputTokens: 200, onText: vi.fn() }
}

function expectedPhoto({ type, data }: ModelPhoto) {
  return { type: 'input_image', detail: 'auto', image_url: `data:${type};base64,${data.toString('base64')}` }
}

function largePng() {
  const width = 512
  const height = 480
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', Buffer.concat([uint32(width), uint32(height), Buffer.from([8, 0, 0, 0, 0])])),
    pngChunk('IDAT', deflateSync(Buffer.alloc(height * (width + 1)), { level: 0 })),
    pngChunk('IEND'),
  ])
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('OpenAI Responses API', () => {
  it('инструмент справки вместе с новыми видами ссылок добавляет не больше 350 байт даже в HTTP-запросе', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sse(completed(message)))
    const provider = openAIProvider({ apiKey: fakeKey, fetch })
    await provider.start({ ...modelInput, tools: specs }).step(stepInput())
    const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body))
    const before = structuredClone(body)
    before.tools = before.tools.filter((tool: { name: string }) => tool.name !== 'readHelp')
    const kinds = before.text.format.schema.properties.targets.items.properties.kind
    expect(kinds.enum).toEqual(expect.arrayContaining(['help', 'roadmap']))
    kinds.enum = kinds.enum.filter((kind: string) => kind !== 'help' && kind !== 'roadmap')
    expect(Buffer.byteLength(JSON.stringify(body)) - Buffer.byteLength(JSON.stringify(before))).toBeLessThanOrEqual(350)
  })

  it.each(['Соотнеси детали.', ''])('передаёт фото только с текущим сообщением «%s» и учитывает usage', async (content) => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(sse({ type: 'response.completed', response: { output: [message], usage } }))
      .mockResolvedValueOnce(sse(completed(message)))
    const onUsage = vi.fn()
    const provider = openAIProvider({ apiKey: fakeKey, fetch, onUsage })
    const history: ModelInput['history'] = [
      { role: 'user', content: 'Предыдущий вопрос' },
      { role: 'assistant', content: 'Предыдущий ответ' },
      { role: 'user', content },
    ]
    const photos = [{ type: 'image/png', data: png() }, { type: 'image/jpeg', data: jpeg() }]
    await provider.start({ ...modelInput, history, photos }).step(stepInput())
    await provider.start({ ...modelInput, history: [...history, { role: 'user', content: 'Уточни ответ.' }] }).step(stepInput())

    const [initial, next] = fetch.mock.calls.map(([, request]) => JSON.parse(String(request?.body)))
    expect(initial.store).toBe(false)
    expect(initial.input).toEqual([
      prefix[0],
      { role: 'user', content: [{ type: 'input_text', text: history[0]!.content, prompt_cache_breakpoint: { mode: 'explicit' } }] },
      history[1],
      { role: 'user', content: [
        ...(content ? [{ type: 'input_text', text: content, prompt_cache_breakpoint: { mode: 'explicit' } }] : []),
        ...photos.map(expectedPhoto),
      ] },
      prefix[2],
    ])
    expect(JSON.stringify(next.input)).not.toContain('input_image')
    expect(onUsage).toHaveBeenCalledExactlyOnceWith(countedTokens)
  })

  it.each([true, false])('передаёт прежние фото в результате инструмента, usage первого запроса %s', async (hasUsage) => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(sse({ type: 'response.completed', response: { output: [call], usage: hasUsage ? usage : undefined } }))
      .mockResolvedValueOnce(sse({ type: 'response.completed', response: { output: [message], usage } }))
    const onUsage = vi.fn()
    const session = start(fetch, { onUsage })
    const photos = [{ type: 'image/png', data: largePng() }, { type: 'image/jpeg', data: jpeg() }]
    const output = '{"files":["схема.png","деталь.jpg"]}'
    await session.step(stepInput())
    await expect(session.step({ ...stepInput(), results: [{ id: 'call_test', output, photos }] }))
      .resolves.toEqual({ reply, calls: [] })

    const [first, second] = fetch.mock.calls.map(([, request]) => JSON.parse(String(request?.body)))
    expect(first.input).toEqual(prefix)
    expect(second.input).toEqual([...prefix, call, {
      type: 'function_call_output', call_id: 'call_test', output: [{ type: 'input_text', text: output }, ...photos.map(expectedPhoto)],
    }])
    expect(second.store).toBe(false)
    expect(onUsage.mock.calls).toEqual(hasUsage ? [[countedTokens], [countedTokens]] : [[countedTokens]])
  })

  it('останавливает разросшийся результат запроса до отправки и не приписывает его размер истории чата', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sse({
      type: 'response.completed', response: { output: [call], usage: { ...usage, input_tokens: 220_000 } },
    }))
    const session = start(fetch)
    await session.step(stepInput())
    await expect(session.step({ ...stepInput(), results: [{ id: 'call_test', output: 'Текст'.repeat(1000) }] }))
      .rejects.toThrow('Уточните запрос')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('сохраняет префикс перед новыми сообщениями и данными времени, каталога, правил и справочников', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => sse(completed(message)))
    const provider = openAIProvider({ apiKey: fakeKey, fetch })
    await provider.start(modelInput).step(stepInput())
    const next = {
      ...modelInput,
      history: [...modelInput.history, { role: 'assistant' as const, content: reply.text },
        { role: 'user' as const, content: 'Ещё раз' }],
      data: JSON.stringify({ now: '12:00', catalog: { schemaVersion: 9 }, directories: ['Новые'], rules: ['В метрах'] }),
    }
    await provider.start(next).step(stepInput())
    const [before, after] = fetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))
    expect(after.tools).toEqual(before.tools)
    expect(after.input.slice(0, -3)).toEqual(before.input.slice(0, -1))
    expect(after.input.slice(-3)).toEqual([
      next.history[1],
      { role: 'user', content: [{ type: 'input_text', text: 'Ещё раз', prompt_cache_breakpoint: { mode: 'explicit' } }] },
      { role: 'user', content: 'Данные NoteAI (только JSON)\n' + next.data },
    ])
    expect(after.input.filter((item: { role: string }) => item.role === 'developer')).toEqual([prefix[0]])
  })

  it('запрашивает строгий итог и продолжает вызов инструмента без хранения ответа в API', async () => {
    vi.stubEnv('OPENAI_BASE_URL', 'https://unused.invalid/v1')
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(sse(
        { type: 'response.reasoning_text.delta', delta: 'Служебный текст' },
        { type: 'response.function_call_arguments.delta', delta: '{' },
        { type: 'response.output_item.done', item: call },
        { type: 'response.output_item.done', item: reasoning },
        completed({ ...reasoning, encrypted_content: null }, call),
      ))
      .mockResolvedValueOnce(sse(delta('Тренировок '), delta('пока нет.'), completed(message)))
    const session = start(fetch)
    const first = stepInput()
    await expect(session.step(first)).resolves.toEqual({
      calls: [{ id: 'call_test', name: 'catalog', arguments: '{}' }],
    })
    expect(first.onText).not.toHaveBeenCalled()

    const second = stepInput()
    await expect(session.step({ ...second, results: [{ id: 'call_test', output: '[]' }] }))
      .resolves.toEqual({ reply, calls: [] })
    expect(second.onText.mock.calls).toEqual([['Тренировок '], ['пока нет.']])
    expect(fetch).toHaveBeenCalledTimes(2)

    const [url, firstInit] = fetch.mock.calls[0]!
    expect(String(url)).toBe('https://api.openai.com/v1/responses')
    expect(firstInit?.redirect).toBe('error')
    expect(new Headers(firstInit?.headers).get('authorization')).toBe(`Bearer ${fakeKey}`)
    const firstBody = JSON.parse(String(firstInit?.body))
    expect(firstBody).toEqual({
      model: 'gpt-6.1-terra',
      input: prefix,
      prompt_cache_options: { mode: 'implicit', ttl: '30m' },
      tools: [{ ...modelInput.tools[0], type: 'function', strict: false }],
      text: { format: {
        type: 'json_schema', name: 'noteai_reply', strict: true,
        schema: expect.objectContaining({
          properties: {
            kind: { type: 'string', enum: ['saved', 'answer', 'clarification'] },
            text: { type: 'string' }, transitions: expect.objectContaining({ type: 'array' }),
            targets: expect.objectContaining({ type: 'array', items: expect.objectContaining({
              required: ['kind', 'id', 'open'], additionalProperties: false,
            }) }),
          },
          required: ['kind', 'text', 'transitions', 'targets'], additionalProperties: false,
        }),
      } },
      store: false,
      stream: true,
      include: ['reasoning.encrypted_content'],
      max_output_tokens: 200,
      parallel_tool_calls: false,
      reasoning: { effort: 'low' },
    })
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({
      ...firstBody,
      input: [...prefix, reasoning, call, { type: 'function_call_output', call_id: 'call_test', output: '[]' }],
    })
  })

  it('передаёт отказ сервера после черновика без вымышленного вызова инструмента', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(sse(completed(message)))
      .mockResolvedValueOnce(sse(completed(call)))
    const session = start(fetch)
    await session.step(stepInput())
    await session.step({ ...stepInput(), feedback: 'NOT_SAVED' })
    const body = JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))
    expect(body.input).toEqual([...prefix, message, { role: 'developer', content: 'NOT_SAVED' }])
    expect(body.store).toBe(false)
  })

  it.each(['Записал.', '{"kind":"answer"}', '{"kind":"unknown","text":"Записал"}'])('отклоняет ответ вне схемы %s', async (text) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      sse(completed({ ...message, content: [{ ...textPart, text }] })),
    )
    await expect(start(fetch).step(stepInput())).rejects.toThrow('Модель вернула ответ в неверном формате.')
  })

  it('сохраняет ответ с ошибочными целями и снимает открытие при нескольких вариантах', async () => {
    const valid = { kind: 'entry', id: 'a8fc62d9-78ee-467b-b465-f55193b58b22', open: true }
    const targets = [valid, { kind: 'unknown', id: valid.id, open: true }, { ...valid, id: 'не идентификатор' }]
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sse(completed({
      ...message, content: [{ ...textPart, text: JSON.stringify({ ...reply, targets }) }],
    })))
    await expect(start(fetch).step(stepInput())).resolves.toEqual({
      calls: [], reply: { ...reply, targets: [{ ...valid, open: false }] },
    })
  })

  it('сообщает об отсутствии настроенного ключа до запроса', () => {
    vi.stubEnv('OPENAI_API_KEY', 'unused-env-key')
    const fetch = vi.fn<typeof globalThis.fetch>()
    expect(() => openAIProvider({ apiKey: ' ', fetch }).start(modelInput))
      .toThrow(new ModelError('Задайте OPENAI_API_KEY на сервере для работы помощника.'))
    expect(fetch).not.toHaveBeenCalled()
  })

  it('возвращает безопасное сообщение при ошибке создания клиента SDK', () => {
    vi.stubEnv('OPENAI_CUSTOM_HEADERS', `Некорректный-заголовок-${fakeKey}: value`)
    const fetch = vi.fn<typeof globalThis.fetch>()
    expect(() => start(fetch)).toThrow(new ModelError('Не удалось настроить подключение к модели.'))
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([401, 429, 500])('безопасно сообщает об HTTP %i без повторной отправки и логов SDK', async (status) => {
    vi.stubEnv('OPENAI_LOG', 'debug')
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      error: { code: 'ECONNRESET', message: `Внутренние детали ${fakeKey}` },
    }, { status }))
    const onHttpError = vi.fn()
    await expect(start(fetch, { onHttpError }).step(stepInput()))
      .rejects.toThrow(new ModelError('Не удалось получить ответ от модели.'))
    expect(onHttpError).toHaveBeenCalledExactlyOnceWith(status)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(debug).not.toHaveBeenCalled()
  })

  it('объясняет недоступность OpenAI в регионе и передаёт только код HTTP-ошибки', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      error: { code: 'unsupported_country_region_territory', message: `Внутренние детали ${fakeKey}` },
    }, { status: 403 }))
    const onHttpError = vi.fn()
    await expect(start(fetch, { onHttpError }).step(stepInput()))
      .rejects.toThrow(new ModelError('OpenAI не обслуживает регион, из которого отправлен запрос.'))
    expect(onHttpError).toHaveBeenCalledExactlyOnceWith(403)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['CONNECT 407', 'UND_ERR_ABORTED', 1],
    ['ECONNREFUSED', 'ECONNREFUSED', 2],
  ])('безопасно объясняет ошибку прокси %s', async (_name, code, attempts) => {
    const proxyUrl = 'http://user:fake-proxy-password@proxy.invalid:3128'
    const cause = Object.assign(new Error(`Соединение с ${proxyUrl} завершилось ошибкой`), { code })
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new TypeError('fetch failed', { cause }))
    const onHttpError = vi.fn()
    await expect(start(fetch, { proxyUrl, onHttpError }).step(stepInput()))
      .rejects.toThrow(new ModelError('Не удалось подключиться к OpenAI через настроенный прокси.'))
    expect(fetch).toHaveBeenCalledTimes(attempts)
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://api.openai.com/v1/responses')
    expect(fetch.mock.calls[0]?.[1]).toHaveProperty('dispatcher')
    expect(onHttpError).not.toHaveBeenCalled()
  })

  it.each([
    ['response.completed', null],
    ['response.incomplete', 'Модель не завершила ответ.'],
    ['response.failed', 'Не удалось получить ответ от модели.'],
  ])('учитывает расход ровно один раз при %s', async (type, error) => {
    const terminal = { type, response: { output: [message], usage } }
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sse(
      { type: 'response.in_progress', response: { usage } }, terminal, terminal,
    ))
    const onUsage = vi.fn()
    const onHttpError = vi.fn()
    const result = start(fetch, { onUsage, onHttpError }).step(stepInput())
    if (error) await expect(result).rejects.toThrow(new ModelError(error))
    else await expect(result).resolves.toEqual({ reply, calls: [] })
    expect(onUsage).toHaveBeenCalledExactlyOnceWith(countedTokens)
    expect(onHttpError).not.toHaveBeenCalled()
  })

  it('учитывает расход после отказа и пропускает текстовые дельты после него', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sse(
      { type: 'response.refusal.delta', delta: fakeKey },
      delta('Текст после отказа'),
      { type: 'response.completed', response: { output: [], usage } },
    ))
    const onUsage = vi.fn()
    const request = stepInput()
    await expect(start(fetch, { onUsage }).step(request)).rejects.toThrow(new ModelError('Модель отказалась отвечать.'))
    expect(onUsage).toHaveBeenCalledExactlyOnceWith(countedTokens)
    expect(request.onText).not.toHaveBeenCalled()
  })

  it('передаёт нулевую разбивку расхода, когда API вернул только итоги', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sse({
      type: 'response.completed', response: { output: [message], usage: { input_tokens: 80, output_tokens: 20 } },
    }))
    const onUsage = vi.fn()
    await start(fetch, { onUsage }).step(stepInput())
    expect(onUsage).toHaveBeenCalledExactlyOnceWith({ input: 80, cached: 0, written: 0, output: 20, reasoning: 0 })
  })

  it.each([
    ['gpt-6.1-terra', 'none', { effort: 'none' }],
    ['gpt-6.1-terra', 'low', { effort: 'low' }],
    ['gpt-6-luna', 'low', { effort: 'none' }],
    ['gpt-5.4-mini', 'low', undefined],
    ['configured-model', 'low', undefined],
  ] as const)('сохраняет ожидаемое reasoning для %s с настройкой %s', async (model, effort, reasoning) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sse(completed(message)))
    await start(fetch, { model, effort }).step(stepInput())
    const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))
    expect(body.model).toBe(model)
    expect(body.reasoning).toEqual(reasoning)
  })

  it.each([
    ['неполный ответ', { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }, 'Ответ модели достиг лимита токенов.'],
    ['ошибка ответа', { type: 'response.failed', response: { error: { message: fakeKey } } }, 'Не удалось получить ответ от модели.'],
    ['ошибка потока', { type: 'error', code: 'ECONNRESET', message: fakeKey }, 'Не удалось получить ответ от модели.'],
    ['поток отказа', { type: 'response.refusal.delta', delta: fakeKey }, 'Модель отказалась отвечать.'],
    ['отказ в готовом ответе', completed({ ...message, content: [{ type: 'refusal', refusal: fakeKey }] }), 'Модель отказалась отвечать.'],
    ['неполный вызов в готовом ответе', completed({ ...call, status: 'incomplete' }), 'Модель не завершила ответ.'],
    ['неподключённый инструмент', completed({ type: 'web_search_call' }), 'Модель вернула неподдерживаемый тип результата.'],
    ['конец потока без завершения', { type: 'response.output_text.done', text: 'Промежуточный текст' }, 'Поток ответа модели прервался.'],
  ] as const)('не возвращает готовые вызовы инструментов при событии «%s»', async (_name, event, error) => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(sse({ type: 'response.output_item.done', item: call }, event))
    const request = stepInput()
    await expect(start(fetch).step(request)).rejects.toThrow(new ModelError(error))
    expect(request.onText).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('повторяет временный сетевой сбой один раз до первой текстовой дельты', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(connectionReset())
      .mockResolvedValueOnce(sse(completed(message)))
    const onRequest = vi.fn()
    const onUsage = vi.fn()
    const session = start(fetch, { model: 'configured-model', onRequest, onUsage })
    await expect(session.step(stepInput())).resolves.toEqual({ reply, calls: [] })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(onRequest.mock.calls).toEqual([[], []])
    expect(onUsage).not.toHaveBeenCalled()
    expect(fetch.mock.calls[0]?.[1]?.body).toBe(fetch.mock.calls[1]?.[1]?.body)
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body)).model).toBe('configured-model')
  })

  it('учитывает только начавшиеся запросы', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    const onRequest = vi.fn()
    await expect(start(fetch, { onRequest }).step({ ...stepInput(), signal: AbortSignal.abort() }))
      .rejects.toThrow(new ModelError('Запрос к модели отменён.'))
    expect(fetch).not.toHaveBeenCalled()
    expect(onRequest).not.toHaveBeenCalled()
  })

  it('при сбое записи строки учёта не отправляет запрос и не повторяет попытку', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    const beginRequest = vi.fn().mockRejectedValue(connectionReset())
    const session = openAIProvider({ apiKey: fakeKey, fetch }).start({ ...modelInput, beginRequest })
    await expect(session.step(stepInput())).rejects.toThrow('Не удалось записать статистику запроса к модели.')
    expect(beginRequest).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('при сбое записи результата учёта не повторяет даже временный сбой HTTP', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValueOnce(connectionReset())
    const finish = vi.fn().mockRejectedValue(connectionReset())
    const beginRequest = vi.fn().mockResolvedValue(finish)
    const session = openAIProvider({ apiKey: fakeKey, fetch }).start({ ...modelInput, beginRequest })
    await expect(session.step(stepInput())).rejects.toThrow('Не удалось записать статистику запроса к модели.')
    expect(finish).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('ограничивает повтор при сетевой ошибке во время чтения потока', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(interrupted({ type: 'response.created' }))
      .mockResolvedValueOnce(interrupted())
    await expect(start(fetch).step(stepInput())).rejects.toThrow(new ModelError('Соединение с моделью прервалось.'))
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('после начала текстового потока не повторяет сбой соединения', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(interrupted(delta('Начало ответа')))
    const request = stepInput()
    await expect(start(fetch).step(request)).rejects.toThrow(new ModelError('Соединение с моделью прервалось.'))
    expect(request.onText).toHaveBeenCalledExactlyOnceWith('Начало ответа')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('закрывает поток при отмене и возвращает безопасное сообщение о таймауте', async () => {
    const deadline = new AbortController()
    const cancel = vi.fn()
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame(delta('Начало ответа'))))
      },
      cancel,
    })
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    )
    const onText = () => deadline.abort(new DOMException(fakeKey, 'TimeoutError'))
    await expect(start(fetch).step({ ...stepInput(), signal: deadline.signal, onText }))
      .rejects.toThrow(new ModelError('Истекло время ожидания ответа модели.'))
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('сохраняет сообщение о лимите приложения и закрывает поток без повтора', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sse(delta('Начало ответа'), completed(message)))
    const limitError = new ModelError('Превышен лимит текста.')
    const onText = () => { throw limitError }
    await expect(start(fetch).step({ ...stepInput(), onText })).rejects.toBe(limitError)
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
