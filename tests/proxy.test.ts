import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, it } from 'vitest'
import { openAIFetch } from '../server/assistant/proxy'
import { openAIProvider } from '../server/assistant/openai'
import { ModelError } from '../server/assistant/provider'

it('использует прокси только для своего транспорта, пустой адрес оставляет прямой маршрут', async () => {
  const local = createServer((request, response) => {
    response.setHeader('Connection', 'close')
    response.end(request.url === '/direct' ? 'напрямую' : 'через прокси')
  })
  local.listen(0, '127.0.0.1')
  await once(local, 'listening')
  try {
    const address = local.address()
    if (!address || typeof address === 'string') throw new Error('Не получен локальный порт')
    const url = `http://127.0.0.1:${address.port}`
    const clientFetch = openAIFetch(url)
    const response = await clientFetch(url + '/direct', { signal: AbortSignal.timeout(2000) })
    expect(await response.text()).toBe('через прокси')
    expect(openAIFetch('   ')).toBe(globalThis.fetch)
    expect(await (await fetch(url + '/direct')).text()).toBe('напрямую')
  }
  finally { local.close() }
})

it('не раскрывает некорректный адрес прокси', () => {
  const create = () => openAIFetch('wrong://private:secret@invalid.local')
  expect(create).toThrow(ModelError)
  expect(create).toThrow('Проверьте AI_PROXY_URL')
  expect(create).not.toThrow(/secret|private|invalid\.local/)
})

it('клиент OpenAI направляет CONNECT на локальный прокси и не показывает адрес при отказе в доступе', async () => {
  const proxy = createServer()
  const connects: { target?: string, authenticated: boolean }[] = []
  proxy.on('connect', (request, socket) => {
    const expected = 'Basic ' + Buffer.from('local-user:local@value').toString('base64')
    connects.push({ target: request.url, authenticated: request.headers['proxy-authorization'] === expected })
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  try {
    const address = proxy.address()
    if (!address || typeof address === 'string') throw new Error('Не получен локальный порт')
    const client = openAIProvider({
      apiKey: 'test-only',
      proxyUrl: `http://local-user:local%40value@127.0.0.1:${address.port}`,
    })
    const session = client.start({ instructions: 'Проверка', data: '{}', history: [], tools: [] })
    const run = session.step({ onText() {}, signal: AbortSignal.timeout(3000), maxOutputTokens: 10, results: [] })
    await expect(run).rejects.toThrow(/прокси/i)
    await expect(run).rejects.not.toThrow(/local-user|local%40value|local@value|127\.0\.0\.1|test-only/)
    expect(connects).toEqual([{ target: 'api.openai.com:443', authenticated: true }])
  }
  finally { proxy.close() }
})
