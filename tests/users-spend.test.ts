import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import { encryptKey } from '../server/accounts/keys'
import type { Registry } from '../server/accounts/registry'
import { monthlySpend, requestAccess } from '../server/accounts/spend'
import { openAIProvider } from '../server/assistant/openai'
import type { ModelRequestAccess } from '../server/assistant/provider'
import { openAITranscriber } from '../server/assistant/transcription'
import { withAccounts } from './users-fixture'

const sharedKey = 'synthetic-shared-key-for-tests'
const privateKey = 'synthetic-private-key-for-tests'
const secret = 'noteai-only-synthetic-test-secret-002'
const reply = { kind: 'answer', text: 'Тестовый ответ.' }
const audio = Buffer.from('тестовая запись')
const model = 'gpt-6.1-terra'

async function createAccount(registry: Registry, monthlyLimit: string) {
  await registry.setAdminPassword('synthetic-test-hash')
  const account = await registry.create({
    name: 'Тест расхода', inviteHash: 'synthetic-invite-hash', quotaMb: 500, sharedKey: true, monthlyLimit,
  })
  return account.id
}

function charges(pool: Pool, accountId: string) {
  return pool.query<{ cost: string | null, shared: boolean }>(
    'select cost, shared from public.spend where account_id = $1', [accountId],
  ).then(({ rows }) => rows)
}

function response() {
  const type = 'response.completed'
  const event = {
    type,
    response: {
      status: 'completed',
      usage: { input_tokens: 10, output_tokens: 10 },
      output: [{
        type: 'message', status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify(reply) }],
      }],
    },
  }
  return new Response(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

function sendPhoto(fetch: typeof globalThis.fetch, access: ModelRequestAccess) {
  const provider = openAIProvider({ requestAccess: access, fetch })
  return provider.start({
    instructions: 'Ответь на вопрос.',
    data: '',
    history: [{ role: 'user', content: 'Что на фото?' }],
    photos: [{ type: 'image/png', data: Buffer.from('тестовое фото') }],
    tools: [],
  }).step({ results: [], signal: AbortSignal.timeout(5000), maxOutputTokens: 200, onText: () => {} })
}

it('пока чат ждёт ответа по фото, диктовка завершается, а второй запрос чата ждёт учёта первого', () => withAccounts(async (registry) => {
  const accountId = await createAccount(registry, '0.000100000')
  const { pool } = registry
  const now = new Date('2026-12-10T12:00:00Z')
  const access = requestAccess(pool, accountId, { apiKey: sharedKey, now: () => now })
  const inFlight = Promise.withResolvers<undefined>()
  const completePhotoRequest = Promise.withResolvers<undefined>()
  const imageFetch = vi.fn<typeof fetch>(async () => {
    inFlight.resolve(undefined)
    await completePhotoRequest.promise
    return response()
  })
  const voiceFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ text: 'Диктовка' }))
  const voice = openAITranscriber({ requestAccess: access, fetch: voiceFetch })
  const photo = sendPhoto(imageFetch, access)
  await Promise.race([inFlight.promise, photo])

  const nextPhoto = sendPhoto(imageFetch, access).catch((error: unknown) => error)
  try {
    await expect(voice.transcribe(audio, AbortSignal.timeout(5000), 1000)).resolves.toBe('Диктовка')
    expect(await monthlySpend(pool, accountId, now)).toEqual({ spent: '0.000075000', incomplete: true })
    expect(imageFetch).toHaveBeenCalledOnce()
  }
  finally {
    completePhotoRequest.resolve(undefined)
    await photo
  }

  expect(await nextPhoto).toMatchObject({ code: 'MODEL_SPEND_LIMIT' })
  expect(imageFetch).toHaveBeenCalledOnce()
  const sent = imageFetch.mock.calls[0]?.[1]
  expect(new Headers(sent?.headers).get('authorization')).toBe(`Bearer ${sharedKey}`)
  expect(JSON.parse(String(sent?.body)).input[1].content[1].type).toBe('input_image')
  expect(await charges(pool, accountId)).toEqual(expect.arrayContaining([
    { cost: '0.00006000', shared: true }, { cost: '0.000075000', shared: true },
  ]))
  expect(await monthlySpend(pool, accountId, now)).toEqual({ spent: '0.000135000', incomplete: false })
}))

it('во время диктовки чат получает ответ, а её цена уже входит в предел для чата и голоса', () => withAccounts(async (registry) => {
  const accountId = await createAccount(registry, '0.000135000')
  const { pool } = registry
  const access = requestAccess(pool, accountId, { apiKey: sharedKey })
  const started = Promise.withResolvers<undefined>()
  const complete = Promise.withResolvers<Response>()
  const voiceFetch = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
    started.resolve(undefined)
    return complete.promise
  })
  const voice = openAITranscriber({ requestAccess: access, fetch: voiceFetch })
  const signal = AbortSignal.timeout(5000)
  const transcription = voice.transcribe(audio, signal, 1000)
  await Promise.race([started.promise, transcription])
  const imageFetch = vi.fn<typeof fetch>(async () => response())
  try {
    expect(await monthlySpend(pool, accountId)).toEqual({ spent: '0.000075000', incomplete: false })
    await expect(sendPhoto(imageFetch, access)).resolves.toMatchObject({ reply })
    await expect(sendPhoto(imageFetch, access)).rejects.toMatchObject({ code: 'MODEL_SPEND_LIMIT' })
    await expect(voice.transcribe(audio, signal, 1000)).rejects.toMatchObject({ code: 'MODEL_SPEND_LIMIT' })
    expect(imageFetch).toHaveBeenCalledOnce()
    expect(voiceFetch).toHaveBeenCalledOnce()
  }
  finally {
    complete.resolve(Response.json({ text: 'Диктовка' }))
    await transcription
  }
  expect(await monthlySpend(pool, accountId)).toEqual({ spent: '0.000135000', incomplete: false })
}))

it('после ошибки и обрыва диктовки цена неизвестна, следующий запрос проходит', () => withAccounts(async (registry) => {
  const accountId = await createAccount(registry, '0.000075000')
  const { pool } = registry
  const access = requestAccess(pool, accountId, { apiKey: sharedKey })
  const controller = new AbortController()
  const voice = openAITranscriber({
    requestAccess: access,
    fetch: vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ text: 17 }))
      .mockImplementationOnce(async () => {
        controller.abort()
        return Response.json({ text: 'Диктовка' })
      }),
  })
  await expect(voice.transcribe(audio, controller.signal, 1000)).rejects.toThrow('Не удалось получить расшифровку')
  await expect(voice.transcribe(audio, controller.signal, 1000)).rejects.toMatchObject({ name: 'AbortError' })
  expect(await charges(pool, accountId)).toEqual([{ cost: null, shared: true }, { cost: null, shared: true }])
  await expect(sendPhoto(async () => response(), access)).resolves.toMatchObject({ reply })
}))

it('перед диктовкой учитывает подтверждённую стоимость чата после сбоя записи', () => withAccounts(async (registry) => {
  const accountId = await createAccount(registry, '0.00006000')
  const { pool } = registry
  const access = requestAccess(pool, accountId, { apiKey: sharedKey })
  await pool.query('alter table public.spend add constraint fail_charge check (cost is null)')
  await expect(sendPhoto(async () => response(), access)).rejects.toMatchObject({ code: 'MODEL_ACCESS_UNAVAILABLE' })
  expect(await charges(pool, accountId)).toEqual([{ cost: null, shared: true }])
  await pool.query('alter table public.spend drop constraint fail_charge')

  const voiceFetch = vi.fn<typeof fetch>()
  const voice = openAITranscriber({ requestAccess: access, fetch: voiceFetch })
  await expect(voice.transcribe(audio, AbortSignal.timeout(5000), 1000)).rejects.toMatchObject({ code: 'MODEL_SPEND_LIMIT' })
  expect(voiceFetch).not.toHaveBeenCalled()
  expect(await charges(pool, accountId)).toEqual([{ cost: '0.00006000', shared: true }])
}))

it('отклоняет неизвестный тариф и считает оплаченный голос в месяце пользователя', () => withAccounts(async (registry) => {
  const accountId = await createAccount(registry, '0.000075000')
  const { pool } = registry
  let now = new Date('2026-12-31T20:59:59Z')
  const access = requestAccess(pool, accountId, { apiKey: sharedKey, now: () => now })
  const voiceFetch = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ text: 'Диктовка' }))
  const voice = openAITranscriber({ requestAccess: access, fetch: voiceFetch })
  const unknown = openAITranscriber({ requestAccess: access, model: 'unknown-model', fetch: voiceFetch })
  const signal = AbortSignal.timeout(5000)
  await expect(unknown.transcribe(audio, signal, 1000)).rejects.toMatchObject({ code: 'MODEL_PRICE_UNKNOWN' })
  await expect(openAIProvider({ requestAccess: access, model: 'unknown-model', fetch: voiceFetch })
    .start({ instructions: '', data: '', history: [], tools: [] })
    .step({ results: [], signal, maxOutputTokens: 200, onText: () => {} }))
    .rejects.toMatchObject({ code: 'MODEL_PRICE_UNKNOWN' })
  expect(voiceFetch).not.toHaveBeenCalled()
  expect(await charges(pool, accountId)).toHaveLength(0)

  await expect(voice.transcribe(audio, signal, 1000)).resolves.toBe('Диктовка')
  expect((await monthlySpend(pool, accountId, now)).spent).toBe('0.000075000')
  await expect(voice.transcribe(audio, signal, 1000)).rejects.toMatchObject({ code: 'MODEL_SPEND_LIMIT' })
  now = new Date('2026-12-31T21:00:00Z')
  expect((await monthlySpend(pool, accountId, now)).spent).toBe('0')
  await expect(voice.transcribe(audio, signal, 1000)).resolves.toBe('Диктовка')
  expect((await monthlySpend(pool, accountId, now)).spent).toBe('0.000075000')
  expect(voiceFetch).toHaveBeenCalledTimes(2)
  expect(await charges(pool, accountId)).toEqual([
    { cost: '0.000075000', shared: true }, { cost: '0.000075000', shared: true },
  ])
}))

it('при повторе читает новый ключ и не сбрасывает подтверждённый расход общего ключа', () => withAccounts(async (registry) => {
  const accountId = await createAccount(registry, '0.01')
  const { pool } = registry
  const now = new Date('2026-12-10T12:00:00Z')
  const access = requestAccess(pool, accountId, { apiKey: sharedKey, secret, now: () => now })
  const signal = AbortSignal.timeout(5000)
  const previous = await access({ kind: 'response', model, priced: true, signal })
  await previous.finish('0.00010000')
  const ciphertext = encryptKey(privateKey, accountId, secret)
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockImplementationOnce(async () => {
      await pool.query('update public.accounts set key_cipher = $2, key_suffix = $3 where id = $1',
        [accountId, ciphertext, privateKey.slice(-4)])
      throw new TypeError('Разрыв соединения', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) })
    })
    .mockImplementationOnce(async () => response())

  await expect(sendPhoto(fetch, access)).resolves.toMatchObject({ reply })
  expect(fetch.mock.calls.map(([, request]) => new Headers(request?.headers).get('authorization')))
    .toEqual([`Bearer ${sharedKey}`, `Bearer ${privateKey}`])
  expect(await charges(pool, accountId)).toEqual(expect.arrayContaining([
    { cost: '0.00010000', shared: true },
    { cost: null, shared: true },
    { cost: '0.00006000', shared: false },
  ]))
  expect(await monthlySpend(pool, accountId, now)).toEqual({ spent: '0.00010000', incomplete: true })
  expect(await monthlySpend(pool, accountId, now, false)).toEqual({ spent: '0.00006000', incomplete: false })

  await pool.query('update public.accounts set enabled = false where id = $1', [accountId])
  await expect(sendPhoto(fetch, access)).rejects.toMatchObject({ code: 'MODEL_ACCESS_DISABLED' })
  await pool.query(
    'update public.accounts set enabled = true, monthly_limit = null, key_cipher = null, key_suffix = null where id = $1',
    [accountId],
  )
  await expect(sendPhoto(fetch, access)).rejects.toMatchObject({ code: 'MODEL_KEY_REQUIRED' })
  expect(fetch).toHaveBeenCalledTimes(2)
}))
