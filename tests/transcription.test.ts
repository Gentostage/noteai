import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { eq } from 'drizzle-orm'
import { createApp, defineEventHandler, setResponseStatus, toNodeListener } from 'h3'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { openAITranscriber, type Transcriber } from '../server/assistant/transcription'
import { createChat } from '../server/assistant/chat'
import { readChat } from '../server/assistant/threads'
import { localDay, spending } from '../server/assistant/spending'
import { db } from '../server/db'
import { chats, sections, transcriptions } from '../server/db/schema'
import { HttpError } from '../server/http/errors'
import { transcriptionRoute } from '../server/http/transcription'
import { useTestDatabase } from './database'

function wave(frames = 16_000, sampleRate = 16_000) {
  const wav = Buffer.alloc(44 + frames * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(sampleRate, 24)
  wav.writeUInt32LE(sampleRate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(frames * 2, 40)
  return wav
}

it('передаёт WAV, языки и сигнал в multipart OpenAI через настроенный транспорт', async () => {
  const request = vi.fn<typeof fetch>(async () => Response.json({ text: 'Привет, Monday', usage: {} }))
  const adapter = openAITranscriber({ apiKey: 'test-only', proxyUrl: 'http://127.0.0.1:23456', fetch: request })
  const wav = wave(160)
  const signal = new AbortController().signal
  expect(adapter.model).toBe('gpt-transcribe')
  expect(await adapter.transcribe(wav, signal)).toBe('Привет, Monday')
  expect(request).toHaveBeenCalledOnce()
  const [url, options] = request.mock.calls[0]!
  expect(url).toBe('https://api.openai.com/v1/audio/transcriptions')
  expect(options).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer test-only' }, redirect: 'error' })
  expect(options?.signal).toBe(signal)
  expect(options).toHaveProperty('dispatcher')
  const form = options?.body as FormData
  expect(form.get('model')).toBe('gpt-transcribe')
  expect(form.getAll('languages[]')).toEqual(['ru', 'en'])
  expect(form.has('language')).toBe(false)
  const file = form.get('file')
  if (!(file instanceof File)) throw new Error('В multipart нет файла')
  expect(file).toMatchObject({ name: 'dictation.wav', type: 'audio/wav' })
  expect(Buffer.from(await file.arrayBuffer())).toEqual(wav)
})

it.each([
  async () => new Response('внутренние данные', { status: 401 }),
  async () => Response.json({ text: 17, details: 'внутренние данные' }),
  async () => new Response('внутренние данные'),
  async () => { throw new Error('внутренние данные') },
])('скрывает ошибки провайдера и отклоняет неправильный ответ', async (request) => {
  const adapter = openAITranscriber({ apiKey: 'test-only', model: 'другая-модель', fetch: request })
  expect(adapter.model).toBe('другая-модель')
  await expect(adapter.transcribe(wave(160), new AbortController().signal))
    .rejects.toThrow(/^Не удалось получить расшифровку OpenAI\.$/u)
})

it('не вызывает транспорт без ключа и при готовом сигнале отмены', async () => {
  const request = vi.fn<typeof fetch>()
  const wav = wave(160)
  const controller = new AbortController()
  await expect(openAITranscriber({ fetch: request }).transcribe(wav, controller.signal)).rejects.toThrow('Для распознавания речи нужен ключ OpenAI.')
  controller.abort()
  await expect(openAITranscriber({ apiKey: 'test-only', fetch: request }).transcribe(wav, controller.signal))
    .rejects.toBe(controller.signal.reason)
  expect(request).not.toHaveBeenCalled()
})

const pool = useTestDatabase()
const database = db(pool)
const transcribe = vi.fn<Transcriber['transcribe']>()
const provider = { model: 'gpt-transcribe', transcribe }
const errorObserved = vi.fn<(error: HttpError) => void>()
const homeChat = randomUUID()
const section = randomUUID()
const sectionChat = randomUUID()
const archivedSection = randomUUID()
const archivedChat = randomUUID()
const chatInArchivedSection = randomUUID()
let base: string

function handle(route: ReturnType<typeof transcriptionRoute>) {
  return defineEventHandler(async (event) => {
    try { return await route(event) }
    catch (error) {
      if (!(error instanceof HttpError)) throw error
      errorObserved(error)
      setResponseStatus(event, error.status)
      return { error: { code: error.code, message: error.message } }
    }
  })
}

const server = createServer(toNodeListener(createApp()
  .use('/api/transcriptions', handle(transcriptionRoute(pool, provider)))
  .use('/timeout', handle(transcriptionRoute(pool, provider, 25)))
  .use('/unknown-price', handle(transcriptionRoute(pool, { ...provider, model: 'другая-модель' })))))

beforeAll(async () => {
  await database.insert(sections).values([
    { id: section, name: 'Музыка' },
    { id: archivedSection, name: 'Путешествия', archived: true },
  ])
  await database.insert(chats).values([
    { id: homeChat, title: 'На Главной' },
    { id: sectionChat, title: 'В разделе', sectionId: section },
    { id: archivedChat, title: 'В архиве', archived: true },
    { id: chatInArchivedSection, title: 'Старый чат раздела', sectionId: archivedSection },
  ])
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Нет локального порта')
  base = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  server.closeAllConnections()
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
})

beforeEach(() => {
  transcribe.mockReset().mockResolvedValue('Тестовая диктовка')
  errorObserved.mockClear()
})

function headersFor(draftId: string) {
  return { 'Content-Type': 'audio/wav', 'X-NoteAI-Draft': draftId }
}

function send(body: Buffer | ReadableStream, headers: Record<string, string>, path = '/api/transcriptions', signal = AbortSignal.timeout(5000)) {
  const options = { method: 'POST', headers, body: Buffer.isBuffer(body) ? new Uint8Array(body) : body, duplex: 'half', signal }
  return fetch(base + path, options)
}

function attempts(draftId: string) {
  return database.select().from(transcriptions).where(eq(transcriptions.draftId, draftId))
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status)
  expect(await response.json()).toMatchObject({ error: { code, message: expect.any(String) } })
}

it('принимает WAV без Content-Length и до модели фиксирует попытку в указанном чате', async () => {
  const draftId = randomUUID()
  const wav = wave(44_100, 44_100)
  transcribe.mockImplementationOnce(async (input, signal) => {
    expect(input).toEqual(wav)
    expect(signal.aborted).toBe(false)
    expect(await attempts(draftId)).toMatchObject([{
      draftId, chatId: sectionChat, sectionId: section, messageId: null,
      model: provider.model, audioMs: 1000, outcome: 'pending', cost: null,
    }])
    return 'Диктовка из раздела'
  })

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(wav.subarray(0, 17))
      controller.enqueue(wav.subarray(17))
      controller.close()
    },
  })
  const response = await send(stream, {
    ...headersFor(draftId.toUpperCase()), 'X-NoteAI-Chat': sectionChat.toUpperCase(), 'X-NoteAI-Section': section.toUpperCase(),
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ text: 'Диктовка из раздела' })
  expect(transcribe).toHaveBeenCalledOnce()
  expect(await attempts(draftId)).toMatchObject([{ outcome: 'success', cost: '0.000075000' }])
})

it('считает пустой ответ успешным и сохраняет стоимость, а неизвестную цену оставляет пустой', async () => {
  const draftId = randomUUID()
  transcribe.mockResolvedValueOnce('')
  const response = await send(wave(160), headersFor(draftId))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ text: '' })
  expect(await attempts(draftId)).toMatchObject([{
    chatId: null, sectionId: null, audioMs: 10, outcome: 'success', cost: '0.000000750',
  }])

  const second = await send(wave(), { ...headersFor(draftId), 'X-NoteAI-Section': section }, '/unknown-price')
  expect(second.status).toBe(200)
  expect(await second.json()).toEqual({ text: 'Тестовая диктовка' })
  expect(await attempts(draftId)).toEqual(expect.arrayContaining([
    expect.objectContaining({ chatId: null, sectionId: section, outcome: 'success', cost: null }),
  ]))
  expect(await attempts(draftId)).toHaveLength(2)
})

it('учитывает каждую диктовку черновика и шаги ответа один раз, до первого сообщения не создаёт чат', async () => {
  const draftId = randomUUID()
  const day = localDay(new Date(), 'UTC')
  const before = (await spending(pool, [day], 'UTC', new Date())).days[day]!
  for (const frames of [16000, 32000]) {
    const response = await send(wave(frames), headersFor(draftId))
    expect(await response.json()).toEqual({ text: 'Тестовая диктовка' })
  }
  expect((await attempts(draftId)).every(r => !r.chatId && !r.messageId)).toBe(true)
  const chat = createChat({ pool, timeZone: 'UTC', provider: {
    start: ({ beginRequest }) => ({
      async step() {
        for (let i = 0; i < 2; i++) {
          const end = await beginRequest!({ model: 'gpt-6.1-terra', startedAt: new Date() })
          await end({
            outcome: 'success', durationMs: 120,
            usage: { input: 100, cached: 0, output: 20, reasoning: 1, written: 0, written30m: 0, written12h: 0 },
          })
        }
        return { calls: [], reply: { kind: 'answer', text: 'Ответ.' } }
      },
    }),
  } })
  try {
    const input = { text: 'Исправлено вручную', voiceDraftId: draftId, clientId: randomUUID(), chatId: null }
    const user = await chat.send(input)
    await chat.idle()
    expect((await chat.send(input)).id).toBe(user.id)
    const { items, chat: details } = await chat.list({ chatId: user.chatId })
    expect(items).toHaveLength(2)
    expect(items[0]!.text).toBe(input.text)
    expect(items[1]!.outcome!.usage).toMatchObject({ input: 200, output: 40, cached: 0, cost: '0.000625000' })
    const tokens = {
      contextTokens: 100, newTokens: { tokens: 240, unknown: false }, cachedTokens: { tokens: 0, unknown: false },
      totalTokens: { tokens: 240, unknown: false },
    }
    expect(details).toMatchObject({
      ...tokens, totalCost: { cost: '0.000625000', unknown: false },
    })
    const after = (await spending(pool, [day], 'UTC', new Date())).days[day]!
    const { rows } = await pool.query('select $1::numeric - $2::numeric = 0.000625 as correct', [after.cost, before.cost ?? '0'])
    expect(rows[0].correct).toBe(true)

    await send(wave(), { ...headersFor(randomUUID()), 'X-NoteAI-Chat': user.chatId })
    const withDictation = await readChat(pool, user.chatId)
    expect(withDictation?.totalCost).toEqual({ cost: '0.000700000', unknown: false })
    expect(withDictation).toMatchObject(tokens)
    const second = await chat.send({ ...input, clientId: randomUUID() })
    await chat.idle()
    expect((await attempts(draftId)).every(r => r.messageId === user.id)).toBe(true)
    expect((await readChat(pool, second.chatId))!.totalCost).toEqual({ cost: '0.00040000', unknown: false })
  }
  finally { await chat.close() }
})

it('отклоняет чужой, отсутствующий или архивный чат и недоступный раздел без учёта и вызова модели', async () => {
  const draftId = randomUUID()
  for (const [chatId, sectionId] of [
    [homeChat, section], [sectionChat], [randomUUID()], [archivedChat],
    [chatInArchivedSection, archivedSection], [undefined, archivedSection], [undefined, randomUUID()],
  ]) {
    const headers = { ...headersFor(draftId), ...(chatId && { 'X-NoteAI-Chat': chatId }), ...(sectionId && { 'X-NoteAI-Section': sectionId }) }
    await expectError(await send(wave(160), headers), 404, 'NOT_FOUND')
  }
  expect(transcribe).not.toHaveBeenCalled()
  expect(await attempts(draftId)).toEqual([])
})

it('требует корректные идентификаторы контекста и тип audio/wav', async () => {
  const draftId = randomUUID()
  const wav = wave(160)
  await expectError(await send(wav, { 'Content-Type': 'audio/wav' }), 400, 'VALIDATION')
  await expectError(await send(wav, headersFor('invalid')), 400, 'VALIDATION')
  await expectError(await send(wav, { ...headersFor(draftId), 'X-NoteAI-Section': 'invalid' }), 400, 'VALIDATION')
  await expectError(await send(wav, { ...headersFor(draftId), 'X-NoteAI-Chat': 'invalid' }), 400, 'VALIDATION')
  await expectError(await send(wav, { ...headersFor(draftId), 'Content-Type': 'audio/webm' }), 415, 'CONTENT_TYPE')
  expect(transcribe).not.toHaveBeenCalled()
  expect(await attempts(draftId)).toEqual([])
})

it('отклоняет повреждённые заголовки, пустые данные и WAV с неподдерживаемыми параметрами', async () => {
  const draftId = randomUUID()
  const wrongRate = wave(160)
  wrongRate.writeUInt32LE(16, 28)
  const wrongSize = wave(160)
  wrongSize.writeUInt32LE(2, 40)
  const stereo = wave(160)
  stereo.writeUInt16LE(2, 22)
  const wrongBits = wave(160)
  wrongBits.writeUInt16LE(24, 34)
  const compressed = wave(160)
  compressed.writeUInt16LE(6, 20)
  const wavs = [Buffer.from('не WAV'), wave(0), wave(160).subarray(0, 48), wave(160, 96_000), wrongRate, wrongSize, stereo, wrongBits, compressed]
  for (const wav of wavs) await expectError(await send(wav, headersFor(draftId)), 400, 'INVALID_AUDIO')
  expect(transcribe).not.toHaveBeenCalled()
  expect(await attempts(draftId)).toEqual([])
})

it('принимает ровно пять минут и отклоняет превышение даже на один отсчёт', async () => {
  const draftId = randomUUID()
  const frames = 16_000 * 300
  const response = await send(wave(frames), headersFor(draftId))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ text: 'Тестовая диктовка' })
  await expectError(await send(wave(frames + 1), headersFor(draftId)), 413, 'AUDIO_TOO_LONG')
  expect(transcribe).toHaveBeenCalledOnce()
  expect(await attempts(draftId)).toMatchObject([{ audioMs: 300_000, cost: '0.022500000' }])
})

it('принимает PCM с расширенным заголовком и RIFF-чанком с байтом выравнивания', async () => {
  const draftId = randomUUID()
  const wav = wave(480, 48_000)
  const pcm = Buffer.from('16001000040000000100000000001000800000aa00389b71', 'hex')
  const junk = Buffer.from('4a554e4b01000000ff00', 'hex')
  const extended = Buffer.concat([wav.subarray(0, 36), pcm, junk, wav.subarray(36)])
  extended.writeUInt32LE(extended.length - 8, 4)
  extended.writeUInt32LE(40, 16)
  extended.writeUInt16LE(0xfffe, 20)
  const response = await send(extended, headersFor(draftId))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ text: 'Тестовая диктовка' })
  expect(await attempts(draftId)).toMatchObject([{ audioMs: 10, outcome: 'success' }])
})

it('отклоняет слишком большой Content-Length и лишние байты в потоке без длины', async () => {
  const draftId = randomUUID()
  const request = httpRequest(base + '/api/transcriptions', {
    method: 'POST', headers: { ...headersFor(draftId), 'Content-Length': 25_000_001 }, signal: AbortSignal.timeout(5000),
  })
  try {
    const reply = once(request, 'response')
    request.flushHeaders()
    const [response] = await reply
    expect(response.statusCode).toBe(413)
    const finished = once(response, 'end')
    response.resume()
    await finished
  }
  finally { request.destroy() }

  const chunk = new Uint8Array(1_000_000)
  let remaining = 25_000_001
  const stream = new ReadableStream({
    pull(controller) {
      const length = Math.min(remaining, chunk.byteLength)
      controller.enqueue(chunk.subarray(0, length))
      remaining -= length
      if (!remaining) controller.close()
    },
  })
  await expectError(await send(stream, headersFor(draftId)), 413, 'BODY_TOO_LARGE')
  expect(transcribe).not.toHaveBeenCalled()
  expect(await attempts(draftId)).toEqual([])
})

it('учитывает ошибку провайдера без цены и не отдаёт его ответ клиенту', async () => {
  const draftId = randomUUID()
  transcribe.mockRejectedValueOnce(new Error('слишком подробный ответ'))
  const response = await send(wave(160), headersFor(draftId))
  expect(response.status).toBe(502)
  expect(await response.json()).toEqual({
    error: { code: 'TRANSCRIPTION_FAILED', message: 'Не удалось распознать речь. Попробуйте ещё раз.' },
  })
  expect(await attempts(draftId)).toMatchObject([{ outcome: 'error', cost: null }])
})

it('по истечении времени прерывает сигнал модели и учитывает ошибку', async () => {
  const draftId = randomUUID()
  transcribe.mockImplementationOnce(() => new Promise(() => {}))
  await expectError(await send(wave(160), headersFor(draftId), '/timeout'), 504, 'TRANSCRIPTION_TIMEOUT')
  expect(transcribe).toHaveBeenCalledOnce()
  expect(transcribe.mock.calls[0]![1].aborted).toBe(true)
  expect(await attempts(draftId)).toMatchObject([{ outcome: 'error', cost: null }])
})

it('при обрыве во время загрузки не создаёт попытку', async () => {
  const draftId = randomUUID()
  const wav = wave(160)
  const incoming = once(server, 'request')
  const request = httpRequest(base + '/api/transcriptions', {
    method: 'POST', headers: { ...headersFor(draftId), 'Content-Length': wav.length }, signal: AbortSignal.timeout(5000),
  })
  request.on('error', () => {})
  try {
    request.write(wav.subarray(0, 20))
    await incoming
  }
  finally { request.destroy() }
  await vi.waitFor(() => expect(errorObserved).toHaveBeenCalledWith(expect.objectContaining({ code: 'TRANSCRIPTION_INTERRUPTED' })))
  expect(transcribe).not.toHaveBeenCalled()
  expect(await attempts(draftId)).toEqual([])
})

it('при обрыве во время распознавания прерывает модель и финализирует попытку без цены', async () => {
  const draftId = randomUUID()
  const connected = new AbortController()
  const entered = Promise.withResolvers<AbortSignal>()
  transcribe.mockImplementationOnce((_wav, signal) => {
    entered.resolve(signal)
    return new Promise(() => {})
  })
  const response = send(wave(160), { ...headersFor(draftId), 'X-NoteAI-Chat': homeChat }, '/api/transcriptions', connected.signal)
    .catch((error: unknown) => error)
  try {
    const signal = await entered.promise
    expect(await attempts(draftId)).toMatchObject([{ chatId: homeChat, outcome: 'pending' }])
    connected.abort()
    expect(await response).toMatchObject({ name: 'AbortError' })
    await vi.waitFor(async () => expect(await attempts(draftId)).toMatchObject([{ outcome: 'interrupted', cost: null }]))
    expect(signal.aborted).toBe(true)
  }
  finally { connected.abort() }
})
