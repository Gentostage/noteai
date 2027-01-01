import { AsyncLocalStorage } from 'node:async_hooks'
import type { Pool, PoolClient } from 'pg'
import type { AgentKey } from '../../shared/agent-keys'
import type { ChatScope } from '../../shared/chat'
import { EngineError } from './errors'

export type AgentScope = {
  kind: 'agent'
  key: Pick<AgentKey, 'id' | 'name' | 'access'>
  sectionId: null
  quotaError?: Error
}

export type ToolScope = ChatScope | AgentScope

export function isAgent(scope?: ToolScope): scope is AgentScope {
  return !!scope && 'kind' in scope && scope.kind === 'agent'
}

type Invocation = { pool: Pool, scope: AgentScope, write: boolean, signal: AbortSignal }
const invocation = new AsyncLocalStorage<Invocation & { client: PoolClient }>()

function denied(): never {
  throw new EngineError('SCOPE_VIOLATION', 'У ключа нет доступа к этой операции.')
}

export async function asAgent<T>(call: Invocation, run: () => Promise<T>) {
  if (call.write && call.scope.key.access !== 'write') denied()
  const { signal, pool } = call
  signal.throwIfAborted()
  const client = await pool.connect()
  // Одно соединение на весь вызов. При обрыве снимаем в том числе ожидание
  // блокировки внутри SQL. Незавершённую транзакцию откатит PostgreSQL.
  const abort = () => client.release(true)
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted) abort()
    signal.throwIfAborted()
    return await invocation.run({ ...call, client }, run)
  }
  finally {
    signal.removeEventListener('abort', abort)
    if (!signal.aborted) client.release()
  }
}

export function agentConnection(pool: Pool) {
  const agent = invocation.getStore()
  if (!agent) return
  if (agent.pool !== pool) denied()
  agent.signal.throwIfAborted()
  return agent.client
}

// Независимая проверка на границе движка. Пропущенный scope у нового инструмента
// не должен превратить его вызов в ручную правку, даже у ключа с правом записи.
export function checkAgentScope(scope?: ToolScope) {
  const agent = invocation.getStore()
  if (agent ? scope !== agent.scope : isAgent(scope)) denied()
}

export function transactionSignal(pool: Pool, mode: 'read' | 'write', scope?: ToolScope) {
  const agent = invocation.getStore()
  if (!agent) {
    if (isAgent(scope)) denied()
    return
  }
  if (pool !== agent.pool || (mode === 'write' && (!agent.write || scope !== agent.scope))) denied()
  agent.signal.throwIfAborted()
  return agent.signal
}
