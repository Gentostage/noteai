import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { getRequestHeader, getRequestProtocol, type H3Event } from 'h3'
import { HttpError } from '../http/errors'

export type Peer = { address: string, secure: boolean }

function normalize(address: string) {
  const clean = address.replace(/^::ffff:(?=\d+\.)/i, '')
  return isIP(clean) === 6 ? new URL('http://[' + clean + ']').hostname.slice(1, -1) : clean
}

// В Docker адрес Caddy может измениться при перезапуске. Разрешаем только
// точный адрес узла, заданного оператором, ни один заголовок его не определяет.
export function peerResolver(proxy?: string) {
  const trusted = proxy?.trim()
  let cached: { addresses: Set<string>, until: number } | undefined
  async function trustedSocket(address: string) {
    if (!trusted) return false
    if (isIP(trusted)) return normalize(trusted) === address
    if (!cached || cached.until <= Date.now()) {
      const result = await lookup(trusted, { all: true }).catch(() => [])
      cached = { addresses: new Set(result.map(item => normalize(item.address))), until: Date.now() + 30_000 }
    }
    return cached.addresses.has(address)
  }
  return async (event: H3Event): Promise<Peer> => {
    const address = normalize(event.node.req.socket.remoteAddress || 'unknown')
    const secure = getRequestProtocol(event, { xForwardedProto: false }) === 'https'
    if (!await trustedSocket(address)) return { address, secure }
    // Крайний справа адрес — клиент нашего прокси. Более ранние значения
    // мог указать сам отправитель.
    const raw = getRequestHeader(event, 'x-forwarded-for')?.split(',').at(-1)?.trim()
    return {
      address: raw && isIP(raw) ? normalize(raw) : address,
      secure: secure || getRequestHeader(event, 'x-forwarded-proto') === 'https',
    }
  }
}

export function browserCheck(event: H3Event, peer: Peer) {
  const site = getRequestHeader(event, 'sec-fetch-site')
  const origin = getRequestHeader(event, 'origin')
  const host = getRequestHeader(event, 'host')
  const target = host && URL.parse((peer.secure ? 'https://' : 'http://') + host)
  if ((site && site !== 'same-origin' && site !== 'none') || (origin && (!target || origin !== target.origin))) {
    throw new HttpError(403, 'FORBIDDEN', 'Источник запроса запрещён.')
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(event.method) && getRequestHeader(event, 'x-noteai') !== '1') {
    throw new HttpError(403, 'FORBIDDEN', 'Требуется заголовок X-NoteAI: 1.')
  }
}
