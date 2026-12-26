import { createHash, randomBytes } from 'node:crypto'
import { and, eq, gt, isNull } from 'drizzle-orm'
import {
  deleteCookie, getCookie, getRequestHeader, getRequestHost, getRequestProtocol,
  setCookie, setResponseHeader,
} from 'h3'
import type { H3Event } from 'h3'
import type { Pool } from 'pg'
import { z } from 'zod'
import { db } from '../db'
import { credentials, sessions } from '../db/schema'
import { HttpError } from '../http/errors'
import { localAccess } from './local-access'
import { hashPassword, passwordSchema, verifyPassword } from './password'

const credentialId = 1
const sessionCookie = 'noteai_session'
const sessionDurationMs = 30 * 24 * 60 * 60 * 1000
const attemptWindowMs = 15 * 60 * 1000
const maxAttempts = 5
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS'])
const loginInput = z.object({ password: passwordSchema, mode: z.enum(['cookie', 'bearer']).default('cookie') })

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function cookieOptions(event: H3Event) {
  return { path: '/', httpOnly: true, sameSite: 'strict' as const, secure: getRequestProtocol(event) === 'https' }
}

function checkBrowserRequest(event: H3Event, requireHeader = true): void {
  if (requireHeader && getRequestHeader(event, 'x-noteai') !== '1') {
    throw new HttpError(403, 'FORBIDDEN', 'Требуется заголовок X-NoteAI: 1')
  }
  const origin = getRequestHeader(event, 'origin')
  if (origin === undefined) return
  const requestUrl = URL.parse(`${getRequestProtocol(event)}://${getRequestHost(event)}`)
  if (origin !== requestUrl?.origin) {
    throw new HttpError(403, 'FORBIDDEN', 'Источник запроса запрещён')
  }
}

export async function setPassword(pool: Pool, password: string): Promise<void> {
  if (!passwordSchema.safeParse(password).success) {
    throw new HttpError(400, 'VALIDATION', 'Пароль должен содержать от 1 до 1024 байт')
  }
  const passwordHash = await hashPassword(password)
  await db(pool).transaction(async (tx) => {
    const now = new Date()
    const account = { passwordHash, attempts: 0, windowStart: now }
    await tx.insert(credentials).values({ id: credentialId, ...account })
      .onConflictDoUpdate({ target: credentials.id, set: account })
    await tx.update(sessions).set({ revokedAt: now })
      .where(and(isNull(sessions.revokedAt), gt(sessions.expiresAt, now)))
  })
}

export async function login(pool: Pool, event: H3Event, input: unknown): Promise<{ expiresAt: Date, token?: string }> {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  checkBrowserRequest(event)
  const { data } = loginInput.safeParse(input)
  if (!data) throw new HttpError(400, 'VALIDATION', 'Требуются пароль и допустимый режим входа')

  const result = await db(pool).transaction(async (tx) => {
    // Эта блокировка сериализует проверку пароля, выдачу сессии и смену пароля.
    const [account] = await tx.select().from(credentials).where(eq(credentials.id, credentialId)).for('update')
    if (!account) return { state: 'denied' } as const

    const now = new Date()
    const windowEnd = account.windowStart.getTime() + attemptWindowMs
    const inWindow = now.getTime() < windowEnd
    const attempts = inWindow ? account.attempts : 0
    if (attempts >= maxAttempts) {
      return { state: 'limited', retryAfter: Math.ceil((windowEnd - now.getTime()) / 1000) } as const
    }

    if (!await verifyPassword(data.password, account.passwordHash)) {
      await tx.update(credentials).set({
        attempts: attempts + 1,
        windowStart: attempts === 0 ? now : account.windowStart,
      }).where(eq(credentials.id, credentialId))
      return { state: 'denied' } as const
    }

    const token = randomBytes(32).toString('base64url')
    const expiresAt = new Date(Date.now() + sessionDurationMs)
    await tx.insert(sessions).values({ tokenHash: hashToken(token), expiresAt })
    await tx.update(credentials).set({ attempts: 0, windowStart: now }).where(eq(credentials.id, credentialId))
    return { state: 'authenticated', token, expiresAt } as const
  })

  if (result.state === 'denied') throw new HttpError(401, 'UNAUTHORIZED', 'Неверный пароль')
  if (result.state === 'limited') {
    setResponseHeader(event, 'Retry-After', result.retryAfter)
    throw new HttpError(429, 'RATE_LIMITED', 'Слишком много попыток входа')
  }
  const { token, expiresAt } = result
  if (data.mode === 'bearer') return { token, expiresAt }
  setCookie(event, sessionCookie, token, { ...cookieOptions(event), expires: expiresAt })
  return { expiresAt }
}

export async function authenticate(pool: Pool, event: H3Event) {
  const authorization = getRequestHeader(event, 'authorization')
  if (authorization === undefined && localAccess(event)) {
    checkBrowserRequest(event, !safeMethods.has(event.method))
    // У некоторых межсайтовых запросов на чтение (например, <script>) нет Origin.
    const site = getRequestHeader(event, 'sec-fetch-site')
    if (site !== undefined && site !== 'same-origin' && site !== 'none') {
      throw new HttpError(403, 'FORBIDDEN', 'Источник запроса запрещён')
    }
    return { tokenHash: null, expiresAt: null }
  }
  const token = authorization === undefined
    ? getCookie(event, sessionCookie)
    : /^Bearer +([^ ]+)$/i.exec(authorization)?.[1]
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new HttpError(401, 'UNAUTHORIZED', 'Требуется вход')
  }
  if (authorization === undefined && !safeMethods.has(event.method)) checkBrowserRequest(event)
  const tokenHash = hashToken(token)
  const [session] = await db(pool).select({ expiresAt: sessions.expiresAt }).from(sessions)
    .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, new Date()), isNull(sessions.revokedAt)))
  if (!session) throw new HttpError(401, 'UNAUTHORIZED', 'Сессия истекла или отозвана')
  return { tokenHash, expiresAt: session.expiresAt }
}

export async function logout(pool: Pool, event: H3Event, tokenHash: string | null): Promise<void> {
  if (tokenHash === null) throw new HttpError(403, 'FORBIDDEN', 'В локальном режиме нет сессии для выхода.')
  await db(pool).update(sessions).set({ revokedAt: new Date() })
    .where(and(eq(sessions.tokenHash, tokenHash), isNull(sessions.revokedAt)))
  deleteCookie(event, sessionCookie, cookieOptions(event))
}
