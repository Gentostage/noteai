import { getRequestURL, send, sendNoContent, setResponseHeader, setResponseStatus, type H3Event } from 'h3'
import type { Pool } from 'pg'
import { identifyAgent, revalidateAgent } from '../accounts/agent-keys'
import type { AgentAccount, UserInstances } from '../accounts/instances'
import { agentInstructions } from '../assistant/prompt'
import { checkOrigin, type Peer } from '../auth/peer'
import { beginRequest } from '../db/maintenance'
import { EngineError } from '../engine/errors'
import { logFailure } from '../log'
import { recordAgentCall, type AgentCallInput } from '../mcp/calls'
import { agentLimits } from '../mcp/limits'
import { mcpRequest } from '../mcp/protocol'
import { agentFailure, executeAgentTool, failureResult, mcpTools } from '../mcp/tools'
import { readJson } from './body'
import { HttpError } from './errors'

const timeoutMs = 30_000
type Identity = Awaited<ReturnType<typeof identifyAgent>>

function httpError(event: H3Event, status: number, message: string, code = -32000) {
  setResponseStatus(event, status)
  return { jsonrpc: '2.0', error: { code, message } }
}

async function serve(
  event: H3Event, registry: Pool, { key, user }: Identity, account: AgentAccount, limits: ReturnType<typeof agentLimits>,
) {
  const { pool, runTool } = account
  const release = beginRequest(pool)
  const disconnected = new AbortController()
  const cancel = () => disconnected.abort()
  const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(timeoutMs)])
  const { req, res } = event.node
  res.once('close', cancel)
  // Во время загрузки тела команда ещё неизвестна. Не удерживаем экземпляр
  // аккаунта бесконечно, если отправитель перестал передавать данные.
  const stopUpload = () => req.destroy()
  signal.addEventListener('abort', stopUpload, { once: true })
  let log: AgentCallInput | undefined
  let finish: (() => void) | undefined
  let status: number | undefined
  let json: string | undefined
  let gapFailed = false
  try {
    const body = await readJson(event, 1024)
    signal.removeEventListener('abort', stopUpload)
    const result = await mcpRequest(body, req.headers, {
      tools: mcpTools, instructions: agentInstructions,
      async call(name, args) {
        const call: AgentCallInput = {
          tool: mcpTools.some(t => t.name === name) ? name : 'unknown',
          keyId: key.id, keyName: key.name, startedAt: new Date(), outcome: 'ok', durationMs: 0, responseBytes: 0,
        }
        log = call
        const slot = limits(key.id)
        if (slot.wait !== undefined) {
          status = 429
          setResponseHeader(event, 'Retry-After', slot.wait)
          return failureResult(call, 'RATE_LIMITED')
        }
        finish = slot.release
        try {
          const result = await runTool(() => executeAgentTool(
            account, key, args, signal, call, () => revalidateAgent(registry, user.id, key.id),
          ), signal)
          signal.throwIfAborted()
          return result!
        }
        catch (error) {
          return agentFailure(call, error, signal)
        }
      },
    })
    status ??= result.status
    if (!res.destroyed && result.body !== undefined) json = JSON.stringify(result.body)
  }
  catch (error) {
    if (log) failureResult(log, 'INTERNAL')
    throw error
  }
  finally {
    signal.removeEventListener('abort', stopUpload)
    res.off('close', cancel)
    if (log) {
      if (json) log.responseBytes = Buffer.byteLength(json)
      if (res.destroyed && !res.writableFinished) failureResult(log, 'ABORTED')
      try {
        await recordAgentCall(account.logPool, log)
      }
      catch (error) {
        logFailure('журнал обращений агента', error)
        gapFailed = !!log.gap
      }
    }
    finish?.()
    release()
  }
  if (res.destroyed) return
  if (gapFailed) return httpError(event, 503, 'Не удалось сохранить сообщение об отсутствующей команде.')
  if (json === undefined) return sendNoContent(event, status)
  setResponseStatus(event, status)
  return send(event, json, 'application/json')
}

export function mcpEndpoint(registry: Pool, instances: UserInstances) {
  const limits = agentLimits()
  return async (event: H3Event, peer: Peer) => {
    try {
      checkOrigin(event, peer)
      if (event.method !== 'POST') {
        setResponseHeader(event, 'Allow', 'POST')
        return httpError(event, 405, 'Используйте POST.')
      }
      const identity = await identifyAgent(registry, event, peer)
      if (getRequestURL(event).search) return httpError(event, 400, 'Не передавайте параметры в адресе.')
      return await instances.serveAgent(identity.user, account => serve(event, registry, identity, account, limits))
    }
    catch (error) {
      if (event.node.res.headersSent || event.node.res.destroyed) return
      if (error instanceof HttpError) {
        if (error.status === 401) setResponseHeader(event, 'WWW-Authenticate', 'Bearer')
        return httpError(event, error.status, error.message, error.code === 'INVALID_JSON' ? -32700 : -32000)
      }
      if (error instanceof EngineError && error.code === 'BUSY') return httpError(event, 503, error.message)
      logFailure('вход MCP', error)
      return httpError(event, 500, 'Не удалось обработать запрос.', -32603)
    }
  }
}
