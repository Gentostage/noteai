import type { H3Event } from 'h3'

const hosts = ['127.0.0.1', '::1', 'localhost']
const addresses = ['127.0.0.1', '::1', '::ffff:127.0.0.1']

function localListener() {
  // Те же приоритеты, что у node-server Nitro. Без host Node слушает все интерфейсы.
  const host = process.env.NITRO_HOST || process.env.HOST
  return !!host && hosts.includes(host) && !process.env.NITRO_UNIX_SOCKET
}

export function assertLocalAccessHost() {
  if (process.env.NOTEAI_LOCAL_ACCESS === '1' && process.env.NOTEAI_TRUSTED_PROXY?.trim()) {
    throw new Error('Вход без пароля недоступен за прокси. Отключите NOTEAI_LOCAL_ACCESS.')
  }
  if (process.env.NOTEAI_LOCAL_ACCESS === '1' && !localListener()) {
    throw new Error('NOTEAI_LOCAL_ACCESS=1 разрешён только на своём ПК. Задайте NITRO_HOST или HOST равным 127.0.0.1, ::1 или localhost и отключите NITRO_UNIX_SOCKET.')
  }
}

export function localAccess(event: H3Event): boolean {
  if (process.env.NOTEAI_LOCAL_ACCESS !== '1' || process.env.NOTEAI_TRUSTED_PROXY?.trim() || !localListener()) return false
  const { headers, headersDistinct, socket } = event.node.req
  const { remoteAddress, localAddress, localPort } = socket
  if (!remoteAddress || !addresses.includes(remoteAddress) || !localAddress || !addresses.includes(localAddress) || !localPort) return false
  if (Object.keys(headers).some(h => h === 'forwarded' || h.startsWith('x-forwarded-') || h === 'x-real-ip')) return false
  if (headersDistinct.host?.length !== 1) return false
  return ['localhost', '127.0.0.1', '[::1]'].some(host => headers.host === `${host}:${localPort}`)
}
