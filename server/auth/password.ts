import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

const saltBytes = 32
const keyBytes = 64
const scryptOptions = { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 * 1024 }

export const passwordSchema = z.string().min(1).refine(password => Buffer.byteLength(password) <= 1024)

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyBytes, scryptOptions, (error, key) => {
      if (error) reject(error)
      else resolve(key)
    })
  })
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(saltBytes)
  const key = await deriveKey(password, salt)
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const [, salt, key] = /^scrypt\$([a-f0-9]{64})\$([a-f0-9]{128})$/.exec(hash) ?? []
  if (!salt || !key) return false
  const candidate = await deriveKey(password, Buffer.from(salt, 'hex'))
  return timingSafeEqual(candidate, Buffer.from(key, 'hex'))
}
