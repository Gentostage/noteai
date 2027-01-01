import { defineEventHandler, getRequestHeader, getRequestURL, setResponseHeader, setResponseStatus, type H3Event } from 'h3'
import { createAgentKey, listAgentKeys, updateAgentKey } from '../accounts/agent-keys'
import { acceptInvitation, identify, revalidate, showInvitation, signIn, signOut, type Identity } from '../accounts/auth'
import { userInstances, type ServerOptions } from '../accounts/instances'
import type { Registry } from '../accounts/registry'
import { accountSettings } from '../accounts/settings'
import { browserCheck, peerResolver, type Peer } from '../auth/peer'
import { pushStatus, subscribe, unsubscribe } from '../push/subscriptions'
import { failure, route } from './api'
import { readJson } from './body'
import { HttpError } from './errors'
import { mcpEndpoint } from './mcp'

const authRoutes = new Set(['POST /api/auth/login', 'POST /api/auth/invite', 'POST /api/auth/invite/preview'])

export function usersApi(registry: Registry, options: ServerOptions, instances = userInstances(registry, options)) {
  const { pool } = registry
  const settings = accountSettings(registry, instances, options)
  const resolvePeer = peerResolver(options.trustedProxy)
  const mcp = mcpEndpoint(pool, instances)
  const sessions = new WeakMap<H3Event, { session: Identity, peer: Peer }>()

  const guard = defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'no-store')
    try {
      if (getRequestURL(event).pathname === '/mcp') return await mcp(event, await resolvePeer(event))
      const path = route(event)
      if (path === 'GET /api/health' || authRoutes.has(path)) return
      const peer = await resolvePeer(event)
      const session = await identify(pool, event, peer)
      const { user, tokenHash, expiresAt } = session
      sessions.set(event, { session, peer })
      event.context.noteaiSession = { tokenHash, expiresAt }
      event.context.publicAccount = { id: user.id, name: user.name, admin: user.admin }
      event.context.revalidateSession = () => revalidate(pool, session)
    }
    catch (error) { return failure(event, error) }
  })

  const handler = defineEventHandler(async event => {
    try {
      const path = route(event)
      if (path === 'GET /api/health') {
        const ok = instances.ready()
        if (!ok) setResponseStatus(event, 503)
        return { ok }
      }
      if (authRoutes.has(path)) {
        const peer = await resolvePeer(event)
        browserCheck(event, peer)
        const input = await readJson(event, 8)
        if (path === 'POST /api/auth/login') return await signIn(pool, event, peer, input)
        if (path === 'POST /api/auth/invite/preview') return await showInvitation(pool, input)
        return await acceptInvitation(pool, event, peer, input)
      }
      const identity = sessions.get(event)
      if (!identity) throw new HttpError(401, 'UNAUTHORIZED', 'Требуется вход.')
      const { session, peer } = identity
      const { user } = session
      switch (path) {
        case 'POST /api/auth/logout':
          await signOut(pool, event, peer, session)
          instances.push.changed(user.id)
          instances.get(user.id)?.disconnect(session.tokenHash)
          return { ok: true }
        case 'GET /api/push':
        case 'POST /api/push':
        case 'DELETE /api/push': {
          const { push } = instances
          if (event.method === 'POST') {
            if (!push.publicKey) throw new HttpError(503, 'PUSH_UNAVAILABLE', 'Уведомления на этой установке не настроены.')
            await subscribe(pool, session, await readJson(event, 4), getRequestHeader(event, 'host'))
          }
          if (event.method === 'DELETE') await unsubscribe(pool, session, await readJson(event, 1))
          if (event.method !== 'GET') push.changed(user.id)
          return await pushStatus(pool, session, push.publicKey)
        }
        case 'GET /api/users':
        case 'PATCH /api/users':
        case 'POST /api/users':
        case 'POST /api/users/invite': {
          if (!user.admin) throw new HttpError(403, 'FORBIDDEN', 'Доступно только администратору.')
          if (path === 'GET /api/users') return await settings.list()
          const input = await readJson(event, 4)
          if (path === 'PATCH /api/users') return await settings.update(input)
          if (path === 'POST /api/users/invite') return await settings.reissue(input)
          return await settings.invite(input)
        }
        case 'GET /api/agents/keys': return await listAgentKeys(pool, user.id)
        case 'POST /api/agents/keys': return await createAgentKey(pool, session, await readJson(event, 1))
        case 'PATCH /api/agents/keys': return await updateAgentKey(pool, session, await readJson(event, 1))
        case 'GET /api/account': return await settings.info(user)
        case 'PATCH /api/account': return await settings.change(event, peer, session, await readJson(event, 16))
        case 'DELETE /api/account': return await settings.remove(event, peer, session, await readJson(event, 8))
        default: {
          const result = await instances.serve(user, event)
          if (path === 'POST /api/restore/apply' || path === 'POST /api/restore/undo') instances.push.changed(user.id)
          if (path === 'POST /api/account/cleanup' && event.node.res.statusCode === 200) return await settings.info(user)
          return result
        }
      }
    }
    catch (error) {
      if (!event.node.res.headersSent && !event.node.res.destroyed) return failure(event, error)
    }
  })
  return { guard, handler, start: instances.start, beginShutdown: instances.beginShutdown, close: instances.close }
}
