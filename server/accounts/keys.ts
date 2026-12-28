import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { HttpError } from '../http/errors'

const keyPurpose = 'noteai/openai-key/v1'
const nonceBytes = 12
const tagBytes = 16
const maxKeyLength = 4096
const version = 'v1.'

export function canStoreKey(secret?: string): boolean {
  return Buffer.byteLength(secret?.trim() ?? '') >= 32
}

function encryptionKey(secret?: string) {
  if (!secret || !canStoreKey(secret)) {
    throw new HttpError(503, 'KEY_STORAGE_UNAVAILABLE', 'Для хранения ключей нужен NOTEAI_SECRET длиной от 32 байт.')
  }
  return Buffer.from(hkdfSync('sha256', secret.trim(), '', keyPurpose, 32))
}

function keyOwner(accountId: string) {
  return Buffer.from(`${keyPurpose}:${accountId}`)
}

export function encryptKey(key: string, accountId: string, secret?: string): string {
  const plaintext = key.trim()
  if (!/^[!-~]+$/u.test(plaintext) || plaintext.length > maxKeyLength) {
    throw new HttpError(400, 'INVALID_MODEL_KEY', 'Проверьте ключ OpenAI.')
  }
  const nonce = randomBytes(nonceBytes)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(secret), nonce, { authTagLength: tagBytes })
  cipher.setAAD(keyOwner(accountId))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return version + Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64url')
}

export function decryptKey(encrypted: string, accountId: string, secret?: string): string {
  const key = encryptionKey(secret)
  try {
    if (!encrypted.startsWith(version)) throw new Error()
    const encoded = encrypted.slice(version.length)
    if (encoded.length > Math.ceil((nonceBytes + tagBytes + maxKeyLength) * 4 / 3)) throw new Error()
    const payload = Buffer.from(encoded, 'base64url')
    if (payload.length <= nonceBytes + tagBytes || payload.toString('base64url') !== encoded) throw new Error()
    const nonce = payload.subarray(0, nonceBytes)
    const tag = payload.subarray(nonceBytes, nonceBytes + tagBytes)
    const ciphertext = payload.subarray(nonceBytes + tagBytes)
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: tagBytes })
    decipher.setAAD(keyOwner(accountId))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  }
  catch {
    throw new HttpError(503, 'MODEL_KEY_UNAVAILABLE', 'Не удалось прочитать личный ключ OpenAI.')
  }
}
