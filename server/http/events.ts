import { setResponseHeaders, type H3Event } from 'h3'
import type { Pool } from 'pg'
import type { Chat } from '../assistant/chat'
import { authenticate } from '../auth'
import { HttpError } from './errors'

export function eventStreams(pool: Pool, chat: Chat, validate?: (event: H3Event) => Promise<void>) {
  const clients = new Map<H3Event, string | null>()
  let closed = false
  function disconnect(tokenHash?: string | null, except = false) {
    for (const [event, hash] of clients) {
      if (tokenHash === undefined || (hash === tokenHash) !== except) event.node.res.end()
    }
  }

  function accountChanged() {
    for (const event of clients.keys()) {
      if (!event.node.res.writableEnded) event.node.res.write('event: account\ndata: {}\n\n')
    }
  }

  function connect(event: H3Event, tokenHash: string | null, generation: string) {
    if (closed) throw new HttpError(503, 'BUSY', 'Сервер завершает работу.')
    const { res } = event.node
    if (res.destroyed) return
    setResponseHeaders(event, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      'x-accel-buffering': 'no',
    })
    clients.set(event, tokenHash)
    res.write(`event: ready\ndata: ${JSON.stringify(generation === 'initial' ? {} : { generation })}\n\n`)
    const unsubscribe = chat.subscribe((update) => {
      if (res.writableEnded) return
      if (res.writableLength > 256 * 1024) return res.end()
      res.write(`event: ${update.type}\ndata: ${JSON.stringify(update)}\n\n`)
    })
    const timer = setInterval(async () => {
      try {
        if (validate) await validate(event)
        else await authenticate(pool, event)
        if (!res.writableEnded) res.write('event: heartbeat\ndata: {}\n\n')
      }
      catch { res.end() }
    }, 15000)
    return new Promise<void>((resolve) => {
      res.once('close', () => {
        clearInterval(timer)
        clients.delete(event)
        unsubscribe()
        resolve()
      })
    })
  }
  function restored(generation: string, windowId?: string) {
    for (const event of clients.keys()) {
      const { res } = event.node
      if (!res.writableEnded) res.write(`event: restored\ndata: ${JSON.stringify({ generation, windowId })}\n\n`)
    }
  }
  function close() {
    closed = true
    disconnect()
  }
  return { connect, disconnect, close, restored, accountChanged }
}
