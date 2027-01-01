import { expect, it, vi } from 'vitest'
import { mcpRequest, type McpToolResult } from '../server/mcp/protocol'

const modern = '2026-07-28'
const legacy = ['2025-11-25', '2025-06-18']
const supported = [modern, ...legacy]
const versionKey = 'io.modelcontextprotocol/protocolVersion'
const meta = { [versionKey]: modern, 'io.modelcontextprotocol/clientCapabilities': {} }
const serverInfo = { name: 'noteai', version: expect.any(String) }
const modernResult = { resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo } }
const cache = { ttlMs: 0, cacheScope: 'private' }
const tools = [{
  name: 'readIssues',
  description: 'Прочитать список узких мест.',
  inputSchema: { type: 'object', additionalProperties: false },
  annotations: { readOnlyHint: true },
}]

function fixture() {
  const call = vi.fn<(name: string, args: unknown) => Promise<McpToolResult>>()
  return { instructions: 'Инструкция сервера.', tools, call }
}

function rpc(method: string, params = {}) {
  return { jsonrpc: '2.0', id: 1, method, params }
}

function headers(method: string, name?: string) {
  return { 'mcp-protocol-version': modern, 'mcp-method': method, 'mcp-name': name }
}

it('показывает поддерживаемые версии и список команд без предварительного подключения', async () => {
  const server = fixture()
  const result = await mcpRequest(rpc('server/discover', { _meta: meta }), headers('server/discover'), server)
  expect(result).toEqual({ status: 200, body: { jsonrpc: '2.0', id: 1, result: {
    ...modernResult, ...cache, supportedVersions: supported, capabilities: { tools: {} }, instructions: server.instructions,
  } } })
  expect(await mcpRequest(rpc('tools/list', { _meta: meta }), headers('tools/list'), server)).toEqual({
    status: 200, body: { jsonrpc: '2.0', id: 1, result: { ...modernResult, ...cache, tools } },
  })
  expect(server.call).not.toHaveBeenCalled()
})

it.each([...legacy, '2025-03-26'])('согласовывает старую версию %s и выполняет запросы без сессии', async (requested) => {
  const server = fixture()
  const protocolVersion = legacy.includes(requested) ? requested : legacy[0]
  expect(await mcpRequest(rpc('initialize', {
    protocolVersion: requested, capabilities: {}, clientInfo: { name: 'TestClient', version: '1.0' },
  }), {}, server)).toEqual({ status: 200, body: { jsonrpc: '2.0', id: 1, result: {
    protocolVersion, serverInfo, instructions: server.instructions, capabilities: { tools: {} },
  } } })
  const transport = { 'mcp-protocol-version': protocolVersion }
  expect(await mcpRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }, transport, server)).toEqual({ status: 202 })
  expect(await mcpRequest({ jsonrpc: '2.0', id: 0, method: 'ping' }, transport, server)).toEqual({
    status: 200, body: { jsonrpc: '2.0', id: 0, result: {} },
  })
  expect(await mcpRequest(rpc('tools/list'), transport, server)).toEqual({
    status: 200, body: { jsonrpc: '2.0', id: 1, result: { tools } },
  })
  server.call.mockResolvedValue({ value: [] })
  expect(await mcpRequest(rpc('tools/call', { name: 'readIssues' }), transport, server)).toEqual({
    status: 200, body: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '[]' }] } },
  })
  expect(server.call).toHaveBeenCalledExactlyOnceWith('readIssues', {})
})

it('отличает неподдерживаемые версии и RPC-методы от ошибок параметров', async () => {
  const server = fixture()
  const requested = '2027-01-01'
  expect(await mcpRequest(rpc('server/discover', { _meta: { ...meta, [versionKey]: requested } }), {
    ...headers('server/discover'), 'mcp-protocol-version': requested,
  }, server)).toMatchObject({ status: 400, body: { id: 1, error: {
    code: -32022, data: { supported, requested },
  } } })
  for (const method of ['ping', 'initialize', 'externalMethod']) {
    const response = await mcpRequest(rpc(method, { _meta: meta }), headers(method), server)
    expect(response).toMatchObject({ status: 404, body: { id: 1, error: { code: -32601 } } })
    expect(JSON.stringify(response)).not.toContain(method)
  }
  expect(await mcpRequest(rpc('server/discover'), headers('server/discover'), server)).toMatchObject({
    status: 400, body: { id: 1, error: { code: -32602 } },
  })
  expect(await mcpRequest(
    rpc('tools/call', { name: 'readIssues', _meta: { [versionKey]: modern } }), headers('tools/call', 'readIssues'), server,
  )).toMatchObject({ status: 400, body: { id: 1, error: { code: -32602 } } })
  expect(await mcpRequest(rpc('tools/list', { _meta: meta, cursor: 'old-cursor' }), headers('tools/list'), server)).toMatchObject({
    status: 200, body: { id: 1, error: { code: -32602 } },
  })
  expect(server.call).not.toHaveBeenCalled()
})

it('не вызывает команду при несогласованных заголовках и повреждённом RPC-конверте', async () => {
  const server = fixture()
  const body = rpc('tools/call', { name: 'readIssues', _meta: meta })
  const transport = headers('tools/call', 'readIssues')
  for (const invalid of [
    { 'mcp-protocol-version': undefined }, { 'mcp-protocol-version': legacy[0] },
    { 'mcp-method': undefined }, { 'mcp-method': 'external-value' },
    { 'mcp-name': undefined }, { 'mcp-name': 'external-value' }, { 'mcp-name': '=?base64?aGVsbG8!?=' },
    { 'mcp-name': ['readIssues', 'readIssues'] },
  ]) {
    const response = await mcpRequest(body, { ...transport, ...invalid }, server)
    expect(response).toMatchObject({ status: 400, body: { id: 1, error: { code: -32020 } } })
    expect(JSON.stringify(response)).not.toContain('external-value')
  }
  for (const method of ['tools/list', 'server/discover', 'tools/call']) {
    expect(await mcpRequest(rpc(method, { _meta: meta }), headers(method, 'readIssues'), server))
      .toMatchObject({ status: 400, body: { error: { code: -32020 } } })
  }
  for (const invalid of [[body], { ...body, id: null }, { ...body, id: 1.5 }, { ...body, result: {} }, { ...body, id: undefined }]) {
    expect(await mcpRequest(invalid, transport, server)).toMatchObject({ status: 400, body: { error: { code: -32600 } } })
  }
  expect(await mcpRequest({ ...body, params: [] }, transport, server)).toMatchObject({
    status: 400, body: { id: 1, error: { code: -32602 } },
  })
  expect(await mcpRequest(rpc('tools/call', { name: 'readIssues', _meta: { [versionKey]: null } }), {
    'mcp-protocol-version': legacy[0],
  }, server)).toMatchObject({ status: 400, body: { id: 1, error: { code: -32602 } } })
  expect(server.call).not.toHaveBeenCalled()
})

it('передаёт аргументы один раз, оборачивает результат команды и сообщает о неизвестной команде', async () => {
  const server = fixture()
  const name = 'readIssues'
  const value = { code: 'INVALID_ARGUMENTS', message: 'Укажите объект.' }
  server.call.mockResolvedValueOnce({ value, isError: true }).mockResolvedValueOnce({ value: null, unknownTool: true })
  expect(await mcpRequest(
    rpc('tools/call', { _meta: meta, name, arguments: null }), headers('tools/call', name), server,
  )).toEqual({ status: 200, body: { jsonrpc: '2.0', id: 1, result: {
    ...modernResult, content: [{ type: 'text', text: JSON.stringify(value) }], isError: true,
  } } })
  const unknown = 'Испытательная команда'
  const encoded = Buffer.from(unknown, 'utf8').toString('base64')
  const response = await mcpRequest(
    rpc('tools/call', { _meta: meta, name: unknown }), headers('tools/call', `=?base64?${encoded}?=`), server,
  )
  expect(response).toMatchObject({ status: 200, body: { id: 1, error: { code: -32602 } } })
  expect(JSON.stringify(response)).not.toContain(unknown)
  expect(server.call.mock.calls).toEqual([[name, null], [unknown, {}]])
})
