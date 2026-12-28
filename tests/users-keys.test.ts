import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { canStoreKey, decryptKey, encryptKey } from '../server/accounts/keys'

const secret = 'noteai-only-synthetic-test-secret-001'
const key = 'synthetic-openai-key-for-unit-tests'

it('шифрует личный ключ новым nonce AES-GCM и сохраняет возможность его прочитать', () => {
  const accountId = randomUUID()
  const first = encryptKey(key, accountId, secret)
  const second = encryptKey(` ${key} `, accountId, secret)
  expect(first).not.toContain(key)
  expect(first).not.toBe(second)
  expect(decryptKey(first, accountId, secret)).toBe(key)
  expect(decryptKey(second, accountId, secret)).toBe(key)
})

it('отклоняет подмену аккаунта, секрета или шифротекста безопасной ошибкой', () => {
  const accountId = randomUUID()
  const encrypted = encryptKey(key, accountId, secret)
  const payload = Buffer.from(encrypted.slice(3), 'base64url')
  payload[28] = payload[28]! ^ 1
  const tampered = 'v1.' + payload.toString('base64url')

  const invalidCases = [
    [encrypted, randomUUID(), secret],
    [encrypted, accountId, secret + 'иное'],
    [tampered, accountId, secret],
  ] as const
  for (const [value, owner, configuredSecret] of invalidCases) {
    expect(() => decryptKey(value, owner, configuredSecret)).toThrow(/^Не удалось прочитать личный ключ OpenAI\.$/u)
  }
})

it('требует настроить NOTEAI_SECRET и отклоняет ключи с управляющими символами', () => {
  expect(canStoreKey()).toBe(false)
  expect(canStoreKey(' '.repeat(64))).toBe(false)
  expect(canStoreKey('short')).toBe(false)
  expect(canStoreKey(secret)).toBe(true)
  expect(() => encryptKey(key, randomUUID())).toThrow('NOTEAI_SECRET')
  expect(() => encryptKey('test\r\nAuthorization', randomUUID(), secret)).toThrow(/^Проверьте ключ OpenAI\.$/u)
})
