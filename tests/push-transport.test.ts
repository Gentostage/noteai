import { createPublicKey, randomUUID, verify } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { generateVapid, pushEndpoint, readSubscription, sendPush, type PushFetch } from '../server/push/transport'
import { phone } from './push-fixture'

const ready = async () => true
const subject = 'https://notes.example'
const data = { title: 'Пробный сигнал', body: 'Сегодня, 14:08', tag: 'check', accountId: randomUUID(), entryId: randomUUID() }
function device({ input }: ReturnType<typeof phone>) {
  return { id: randomUUID(), created_at: new Date(), subject, endpoint: input.endpoint, ...input.keys }
}

it('устройство читает зашифрованное тело, подпись VAPID относится к адресу службы и сайту', async () => {
  const target = phone()
  const vapid = generateVapid()
  let calls = 0
  const send: PushFetch = async (url, request) => {
    calls++
    expect(url).toBe(target.input.endpoint)
    expect(request.redirect).toBe('manual')
    expect(request.credentials).toBe('omit')
    expect(request.signal).toBeInstanceOf(AbortSignal)
    expect(request.method?.toUpperCase()).toBe('POST')
    const h = new Headers(request.headers)
    expect(h.get('content-encoding')).toBe('aes128gcm')
    expect(h.get('ttl')).toBe('235')
    expect(h.get('topic')).toBe(data.tag)
    const [jwt, key] = h.get('authorization')!.replace(/^vapid t=/, '').split(', k=')
    expect(key).toBe(vapid.publicKey)
    const [header, claims, signature] = jwt!.split('.')
    const publicKey = Buffer.from(key!, 'base64url')
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toMatchObject({
      aud: new URL(url).origin, sub: subject, exp: expect.any(Number),
    })
    expect(verify('sha256', Buffer.from(header + '.' + claims), {
      key: createPublicKey({ format: 'jwk', key: {
        kty: 'EC', crv: 'P-256', x: publicKey.subarray(1, 33).toString('base64url'), y: publicKey.subarray(33).toString('base64url'),
      } }),
      dsaEncoding: 'ieee-p1363',
    }, Buffer.from(signature!, 'base64url'))).toBe(true)
    expect(Buffer.from(request.body as Uint8Array).includes(data.title)).toBe(false)
    expect(target.decode(request)).toEqual(data)
    return new Response(null, { status: 307, headers: { Location: 'https://other.invalid/private' } })
  }
  expect(await sendPush(device(target), vapid, data, 235, ready, send)).toMatchObject({ status: 307 })
  expect(calls).toBe(1)
})

it('адрес проверяется и при регистрации, и перед отправкой, отозванный сеанс запрос не отправляет', async () => {
  const target = phone()
  const send = vi.fn<PushFetch>()
  const keys = generateVapid()
  for (const endpoint of ['https://web.push.apple.com/abc', 'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc', 'https://wns2-pn1p.notify.windows.com/w/?token=abc']) {
    expect(pushEndpoint(endpoint)).toBe(true)
  }
  for (const endpoint of [
    'http://web.push.apple.com/device', 'https://web.push.apple.com:445/device', 'https://web.push.apple.com./device',
    'https://web.push.apple.com.other.invalid/a', 'https://web.push.apple.com@localhost/a', 'https://a@web.push.apple.com/a',
    'https://127.0.0.1/a', 'https://[::1]/a', 'https://fcm.googleapis.com/v1/projects/x', 'https://other.invalid/a',
    'https://a.notify.windows.com.local/w/', 'https://web.push.apple.com/a#x', ' https://web.push.apple.com/a',
  ]) {
    await expect(readSubscription({ ...target.input, endpoint })).rejects.toMatchObject({ status: 400 })
    expect(await sendPush({ ...device(target), endpoint }, keys, data, 60, ready, send)).toEqual({ status: 410 })
  }
  for (const keys of [{ ...target.input.keys, auth: 'abc' }, { ...target.input.keys, p256dh: Buffer.alloc(65, 4).toString('base64url') }]) {
    await expect(readSubscription({ ...target.input, keys })).rejects.toMatchObject({ status: 400 })
  }
  await expect(readSubscription({ ...target.input, expirationTime: Date.now() - 10 })).rejects.toMatchObject({ status: 400 })
  await sendPush(device(target), keys, data, 60, async () => false, send)
  expect(send).not.toHaveBeenCalled()
})
