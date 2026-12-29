import { createHash, generateKeyPairSync } from 'node:crypto'
import { buildPushPayload, type PushSubscription } from '@block65/webcrypto-web-push'
import { z } from 'zod'
import { HttpError } from '../http/errors'

// Не используем перенаправления, произвольные порты, имена с суффиксами
// и адреса, которые URL пришлось бы исправлять при разборе.
export function pushEndpoint(raw: string) {
  const url = URL.parse(raw)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port
    || raw !== url.href || raw.includes('#') || url.pathname === '/') return false
  switch (url.hostname) {
    case 'web.push.apple.com': return true
    case 'fcm.googleapis.com': return /^\/(?:fcm\/send|wp)\/.+/.test(url.pathname)
    case 'updates.push.services.mozilla.com': return url.pathname.startsWith('/wpush/')
    default: return /^[a-z0-9-]+\.notify\.windows\.com$/.test(url.hostname) && url.pathname.startsWith('/w/')
  }
}

const encodedKey = (length: number) => z.string().max(100).refine(raw => {
  const bytes = Buffer.from(raw, 'base64url')
  return bytes.length === length && raw === bytes.toString('base64url')
})
const subscription = z.strictObject({
  endpoint: z.string().max(2048).refine(pushEndpoint),
  keys: z.strictObject({ p256dh: encodedKey(65), auth: encodedKey(16) }),
  expirationTime: z.int().positive().max(8640000000000000).nullish(),
})

export async function readSubscription(input: unknown): Promise<PushSubscription> {
  const { data } = subscription.safeParse(input)
  if (data && (data.expirationTime == null || data.expirationTime > Date.now())) {
    const bytes = Buffer.from(data.keys.p256dh, 'base64url')
    if (bytes[0] === 4 && await crypto.subtle.importKey('raw', bytes,
      { name: 'ECDH', namedCurve: 'P-256' }, false, []).catch(() => null)) {
      return { ...data, expirationTime: data.expirationTime ?? null }
    }
  }
  throw new HttpError(400, 'INVALID_SUBSCRIPTION', 'Неверная подписка. Проверьте разрешение и включите уведомления заново.')
}

export function generateVapid() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const { x, y, d } = privateKey.export({ format: 'jwk' })
  const publicKey = Buffer.concat([Buffer.of(4), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')])
  return { publicKey: publicKey.toString('base64url'), privateKey: d! }
}

export type PushKeys = ReturnType<typeof generateVapid>
export type Device = {
  id: string, endpoint: string, auth: string, p256dh: string, subject: string, created_at: Date,
}
export type NotificationData = {
  title: string, body: string, tag: string, accountId: string, entryId?: string, clientId?: string,
}

export const pushTopic = (owner: string, occurrence: string) =>
  createHash('sha256').update(owner + ':' + occurrence).digest('base64url').slice(0, 32)

export type PushFetch = (url: string, request: RequestInit) => Promise<Response>

export async function sendPush(
  device: Device, keys: PushKeys, data: NotificationData, ttl: number, active: () => Promise<boolean>,
  send: PushFetch = fetch,
) {
  // Источник данных здесь — реестр, проверяем адрес заново и при отправке.
  if (!pushEndpoint(device.endpoint)) return { status: 410 }
  const { endpoint, p256dh, auth, subject } = device
  const payload = await buildPushPayload({ data, options: { ttl, urgency: 'high', topic: data.tag } },
    { endpoint, keys: { p256dh, auth }, expirationTime: null }, { ...keys, subject })
  if (!await active()) return
  const response = await send(endpoint, {
    ...payload, redirect: 'manual', signal: AbortSignal.timeout(8000), credentials: 'omit',
  })
  void response.body?.cancel().catch(() => {})
  return { status: response.status, retryAfter: response.headers.get('retry-after') }
}
