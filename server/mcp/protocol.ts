import type { IncomingHttpHeaders } from 'node:http'

const modernVersion = '2026-07-28'
const latestLegacyVersion = '2025-11-25'
const legacyVersions = [latestLegacyVersion, '2025-06-18']
const supportedVersions = [modernVersion, ...legacyVersions]
const versionKey = 'io.modelcontextprotocol/protocolVersion'
const clientInfoKey = 'io.modelcontextprotocol/clientInfo'
const capabilitiesKey = 'io.modelcontextprotocol/clientCapabilities'
const serverInfo = { name: 'noteai', version: '1.0.0' }
const capabilities = { tools: {} }
const cache = { ttlMs: 0, cacheScope: 'private' }

type RequestId = string | number
type McpResponse = { status: number, body?: unknown }

export type McpToolResult = { value: unknown, isError?: boolean, unknownTool?: boolean }

type McpServer = {
  instructions: string
  tools: readonly {
    name: string
    description: string
    inputSchema: unknown
    annotations: {
      readOnlyHint?: boolean
      destructiveHint?: boolean
      idempotentHint?: boolean
      openWorldHint?: boolean
      title?: string
    }
  }[]
  call: (name: string, args: unknown) => Promise<McpToolResult>
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isInteger(value))
}

function isImplementation(value: unknown) {
  return isObject(value) && typeof value.name === 'string' && typeof value.version === 'string'
}

function error(status: number, id: RequestId | undefined, code: number, message: string, data?: unknown): McpResponse {
  return {
    status,
    body: {
      jsonrpc: '2.0',
      ...(id !== undefined && { id }),
      error: { code, message, ...(data !== undefined && { data }) },
    },
  }
}

function success(id: RequestId, modern: boolean, result: Record<string, unknown>): McpResponse {
  const metadata = modern ? { resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo } } : {}
  return { status: 200, body: { jsonrpc: '2.0', id, result: { ...metadata, ...result } } }
}

function headerMismatch(id: RequestId | undefined, header: string) {
  return error(400, id, -32020, `Проверьте заголовок ${header}.`)
}

function nameMatches(header: string | string[] | undefined, name: string) {
  if (typeof header !== 'string' || !/^[\t -~]*$/.test(header)) return false
  if (header.startsWith('=?base64?') && header.endsWith('?=')) {
    return name.isWellFormed() && header.slice(9, -2) === Buffer.from(name, 'utf8').toString('base64')
  }
  return header === name && header.trim() === header
}

export async function mcpRequest(body: unknown, headers: IncomingHttpHeaders, server: McpServer): Promise<McpResponse> {
  const id = isObject(body) && isRequestId(body.id) ? body.id : undefined
  if (!isObject(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string' ||
    (body.id !== undefined && id === undefined) || 'result' in body || 'error' in body) {
    return error(400, id, -32600, 'Некорректный запрос JSON-RPC.')
  }
  const { method, params } = body
  if (params !== undefined && !isObject(params)) {
    return error(400, id, -32602, 'Параметры запроса должны быть объектом.')
  }
  const version = headers['mcp-protocol-version']
  if (version !== undefined && (typeof version !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(version))) {
    return headerMismatch(id, 'MCP-Protocol-Version')
  }
  const methodHeader = headers['mcp-method']
  if (methodHeader !== undefined && (methodHeader !== method || !/^[!-~]+$/.test(method))) {
    return headerMismatch(id, 'Mcp-Method')
  }
  const meta = isObject(params?._meta) ? params._meta : undefined
  const claimed = meta?.[versionKey]
  if (meta && versionKey in meta && typeof claimed !== 'string') {
    return error(400, id, -32602, 'Версия в метаданных MCP должна быть строкой.')
  }
  if (typeof claimed === 'string' && claimed !== version) return headerMismatch(id, 'MCP-Protocol-Version')
  if (version !== undefined && !supportedVersions.includes(version)) {
    return error(400, id, -32022, 'Версия MCP не поддерживается.', { supported: supportedVersions, requested: version })
  }

  const modern = version === modernVersion
  if (method === 'initialize' && !modern && claimed === undefined && id !== undefined) {
    const requested = params?.protocolVersion
    if (typeof requested !== 'string' || !isImplementation(params?.clientInfo) || !isObject(params?.capabilities)) {
      return error(400, id, -32602, 'Для initialize укажите версию, возможности и сведения о клиенте.')
    }
    return success(id, false, {
      protocolVersion: legacyVersions.includes(requested) ? requested : latestLegacyVersion,
      capabilities, serverInfo, instructions: server.instructions,
    })
  }
  if (version === undefined) return headerMismatch(id, 'MCP-Protocol-Version')
  if (id === undefined) {
    return modern ? error(400, undefined, -32600, 'Уведомление не поддерживается.') : { status: 202 }
  }

  if (modern) {
    if (methodHeader === undefined) return headerMismatch(id, 'Mcp-Method')
    if (!meta || typeof claimed !== 'string' || !isObject(meta[capabilitiesKey]) ||
      (clientInfoKey in meta && !isImplementation(meta[clientInfoKey]))) {
      return error(400, id, -32602, 'Проверьте метаданные запроса MCP.')
    }
  }
  const named = method === 'tools/call' || method === 'prompts/get' || method === 'resources/read'
  const name = method === 'resources/read' ? params?.uri : params?.name
  const nameHeader = headers['mcp-name']
  if ((nameHeader !== undefined || (modern && named)) &&
    (!named || typeof name !== 'string' || !nameMatches(nameHeader, name))) {
    return headerMismatch(id, 'Mcp-Name')
  }
  switch (method) {
    case 'server/discover':
      if (modern) return success(id, true, { supportedVersions, capabilities, instructions: server.instructions, ...cache })
      break
    case 'ping':
      if (!modern) return success(id, false, {})
      break
    case 'tools/list':
      if (params?.cursor !== undefined) return error(200, id, -32602, 'Недействительный курсор списка команд.')
      return success(id, modern, { tools: server.tools, ...(modern && cache) })
    case 'tools/call': {
      if (typeof name !== 'string') return error(200, id, -32602, 'Укажите имя команды.')
      const { value, isError, unknownTool } = await server.call(name, params?.arguments === undefined ? {} : params.arguments)
      if (unknownTool) return error(200, id, -32602, 'Команда не найдена.')
      return success(id, modern, {
        content: [{ type: 'text', text: JSON.stringify(value) ?? 'null' }],
        ...(isError && { isError: true }),
      })
    }
  }
  return error(modern ? 404 : 200, id, -32601, 'Метод MCP не поддерживается.')
}
