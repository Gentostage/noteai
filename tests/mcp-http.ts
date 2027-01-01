import type { AgentAccess, AgentKey } from '../shared/agent-keys'
import { client, type AdminHttp } from './users-http'

export const mcpHeaders = {
  'Accept': 'application/json, text/event-stream',
  'Content-Type': 'application/json',
  'MCP-Protocol-Version': '2025-11-25',
}

export function mcpClient(origin: string, token: string) {
  function request(method: string, params = {}, signal?: AbortSignal) {
    return fetch(origin + '/mcp', {
      method: 'POST', headers: { ...mcpHeaders, Authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal,
    })
  }
  async function call(name: string, args: unknown = {}, signal?: AbortSignal) {
    const response = await request('tools/call', { name, arguments: args }, signal)
    const raw = await response.text()
    if (raw.includes(token)) throw new Error('В ответе оказался секрет.')
    const { result, error } = JSON.parse(raw)
    return {
      status: response.status, bytes: Buffer.byteLength(raw),
      isError: Boolean(error || result?.isError), data: error ?? JSON.parse(result.content[0].text),
    }
  }
  return { request, call }
}

export async function connectAgent({ origin, cookie }: Pick<AdminHttp, 'origin' | 'cookie'>, access: AgentAccess = 'read', name = 'Агент') {
  const api = client(origin, cookie)
  const response = await api('POST /agents/keys', { name, access })
  if (!response.ok) throw new Error('Не удалось создать ключ, HTTP ' + response.status)
  const { key, token } = await response.json() as { key: AgentKey, token: string }
  return {
    api, key, token, ...mcpClient(origin, token),
    update: (edit: { access: AgentAccess } | { revoke: true }) => api('PATCH /agents/keys', { id: key.id, ...edit }),
  }
}
