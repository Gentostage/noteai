import { createDecipheriv, createECDH, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import type { NotificationData, PushFetch } from '../server/push/transport'

// Ключи генерирует «устройство». Оно читает данные RFC 8291 независимо от библиотеки отправителя.
export function phone() {
  const local = createECDH('prime256v1')
  const publicKey = local.generateKeys()
  const auth = randomBytes(16)
  const input = {
    endpoint: 'https://web.push.apple.com/' + randomUUID(), expirationTime: null,
    keys: { p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') },
  }
  function decode(request: RequestInit): NotificationData {
    if (!(request.body instanceof Uint8Array)) throw new Error('Нет шифротекста')
    const body = Buffer.from(request.body)
    const salt = body.subarray(0, 16)
    if (body.readUInt32BE(16) !== 4096 || body[20] !== 65) throw new Error('Формат Web Push')
    const peer = body.subarray(21, 86)
    const info = Buffer.concat([Buffer.from('WebPush: info\0'), publicKey, peer])
    const ikm = Buffer.from(hkdfSync('sha256', local.computeSecret(peer), auth, info, 32))
    const derive = (name: string, n: number) => Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: ' + name + '\0', n))
    const decipher = createDecipheriv('aes-128-gcm', derive('aes128gcm', 16), derive('nonce', 12))
    decipher.setAuthTag(body.subarray(-16))
    const plain = Buffer.concat([decipher.update(body.subarray(86, -16)), decipher.final()])
    const end = plain.lastIndexOf(2)
    if (end < 0 || plain.subarray(end + 1).some(Boolean)) throw new Error('Неверный конец уведомления')
    return JSON.parse(plain.subarray(0, end).toString())
  }
  return { input, decode, received: [] as NotificationData[] }
}

export function fakePush(...devices: ReturnType<typeof phone>[]) {
  const calls: string[] = []
  const pushFetch: PushFetch = async (url, request) => {
    calls.push(url)
    const device = devices.find(item => item.input.endpoint === url)
    if (!device) throw new Error('Неизвестный адрес')
    device.received.push(device.decode(request))
    return new Response(null, { status: 201 })
  }
  return { calls, pushFetch, secret: randomUUID() }
}
