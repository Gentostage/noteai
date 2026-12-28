import { createHash } from 'node:crypto'
import { DrizzleQueryError } from 'drizzle-orm'
import { afterEach, expect, test, vi } from 'vitest'
import { clientNetwork } from '../server/auth/peer'
import { ModelError, type ModelProvider } from '../server/assistant/provider'
import { createChat } from '../server/assistant/chat'
import { pagePolicy } from '../server/http/page-policy'
import { logFailure } from '../server/log'
import { withTemporaryDatabase } from './temp-db'

afterEach(() => { vi.restoreAllMocks() })
const captureLog = () => vi.spyOn(console, 'error').mockImplementation(() => {})

test('страница разрешает только свои встроенные скрипты', () => {
  const code = 'window.answer = 42'
  const policy = pagePolicy(`<script type="module" src="/_nuxt/a.js"></script><script>${code}</script><script type="importmap">{}</script>`)
  const scripts = policy.split('; ').find(rule => rule.startsWith('script-src'))!
  expect(scripts).toBe("script-src 'self' " + [code, '{}'].map(text =>
    `'sha256-${createHash('sha256').update(text).digest('base64')}'`).join(' '))
  expect(policy).toContain("default-src 'none'")
  expect(policy).toContain("frame-ancestors 'none'")
})

test('попытки входа с разных адресов одной сети IPv6 считаются вместе', () => {
  expect(clientNetwork('2001:db8:1:2:aaaa::1')).toBe(clientNetwork('2001:db8:1:2:ffff:0:0:9'))
  expect(clientNetwork('2001:db8:1:2::1')).not.toBe(clientNetwork('2001:db8:1:3::1'))
  expect(clientNetwork('2001:db8::1')).toBe('2001:db8:0:0::/64')
  expect(clientNetwork('::1')).toBe('0:0:0:0::/64')
  expect(clientNetwork('192.0.2.7')).toBe('192.0.2.7')
})

test('журнал ошибок хранит код и место, но не текст и параметры запроса', () => {
  const log = captureLog()
  const cause = Object.assign(new Error('дубликат «личная запись»'), { code: '42P01' })
  logFailure('GET /api/home', new DrizzleQueryError('select личная запись', ['личный параметр'], cause))
  const line = String(log.mock.calls[0]?.[0])
  expect(line).toContain('GET /api/home')
  expect(line).toContain('42P01')
  expect(line).toContain('security.test.ts')
  expect(line).not.toMatch(/личн/)
})

test.each([
  ['сбой программы попадает в журнал', new TypeError('личный текст'), 1],
  ['ожидаемая ошибка модели журнал не засоряет', new ModelError('Модель недоступна.'), 0],
])('%s', async (_, failure, lines) => {
  await withTemporaryDatabase(async pool => {
    const log = captureLog()
    const provider: ModelProvider = { start: () => ({ step: () => Promise.reject(failure) }) }
    const chat = createChat({ pool, provider, timeZone: 'UTC' })
    try {
      await chat.send({ clientId: crypto.randomUUID(), text: 'Проба', sectionId: null })
      await chat.idle()
      expect(log).toHaveBeenCalledTimes(lines)
      if (lines) expect(String(log.mock.calls[0]?.[0])).toMatch(/ход чата.*TypeError/)
      expect(JSON.stringify(log.mock.calls)).not.toContain('личный текст')
    }
    finally { await chat.close() }
  })
})
