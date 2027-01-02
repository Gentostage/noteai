import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { messageSchema } from '../../shared/commands'
import { containsAgentToken } from '../accounts/agent-keys'
import type { AgentAccount } from '../accounts/instances'
import { checkWriteQuota } from '../accounts/quota'
import { agentTools } from '../assistant/tools'
import { asAgent, type AgentScope } from '../engine/agent-access'
import { EngineError, parse } from '../engine/errors'
import { HttpError } from '../http/errors'
import { logFailure } from '../log'
import type { AgentCallInput } from './calls'
import type { McpToolResult } from './protocol'

const writeArgs = z.looseObject({ clientId: messageSchema.shape.clientId.optional() })
const operations = z.array(z.looseObject({ op: z.string() }))
export const mcpTools = agentTools.map(({ spec, write }) => {
  const { name, parameters } = spec
  let { description } = spec
  const properties = { ...parameters.properties as Record<string, unknown> }
  delete properties.reply
  delete properties.photos
  if (write) properties.clientId = { type: 'string', minLength: 1, maxLength: 200 }
  if (name === 'applyPlan') description = 'Настройки и записи таблиц одним планом.'
  if (name === 'findEntries') {
    description = 'folder=true — папки, folder=false — записи. list=titles ищет цели ссылок среди заметок и дел. '
      + 'С list=titles допустимы только query и offset, параметр area запрещён. Карточки ищи через area=boards и query. '
      + 'Для тегов заметок укажи area=notes и tag по имени. '
      + 'list=overdue с query и tag вернёт просроченные дела и команду moveAll для переноса на сегодня. '
      + 'В parentId передай UUID доски для поиска колонок или UUID колонки для поиска её карточек.'
    for (const id of ['parentId', 'labelSectionId']) properties[id] = { type: ['string', 'null'], format: 'uuid' }
  }
  return {
    name, description,
    inputSchema: { ...parameters, properties },
    annotations: { readOnlyHint: !write && name !== 'reportGap', destructiveHint: write, openWorldHint: false },
  }
})

const knownTools = new Map(agentTools.map(tool => [tool.spec.name, tool]))
const collection = z.uuid().toLowerCase()

function tableId(input: unknown) {
  if (!input || typeof input !== 'object') return
  const ids = new Set<string>()
  const rows = 'commands' in input && Array.isArray(input.commands) ? input.commands : [input]
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !('collectionId' in row)) continue
    const id = collection.safeParse(row.collectionId)
    if (id.success) ids.add(id.data)
    if (ids.size > 1) return
  }
  return ids.values().next().value
}

// Причины для журнала не содержат значений из аргументов и текста исключений.
const reasons: Record<string, string> = {
  VALIDATION: 'Проверьте параметры команды.',
  CONSTRAINT: 'Значение нарушает ограничения поля.',
  SCOPE_VIOLATION: 'У ключа нет доступа к операции.',
  READ_ONLY: 'Ключ разрешает только чтение.',
  QUOTA: 'Место для новых записей закончилось.',
  CONFLICT: 'Данные изменились. Прочитайте их ещё раз.',
  NOT_FOUND: 'Запись или настройка не найдена.',
  DEPENDENCY: 'От объекта зависят другие данные.',
  MIXED_CURRENCIES: 'В расчёте разные валюты.',
  INVALID_AGGREGATE: 'Этот столбец не поддерживает выбранный расчёт.',
  UNAUTHORIZED: 'Действие ключа прекращено.',
  BUSY: 'Сервер занят. Повторите вызов.',
  RATE_LIMITED: 'Слишком много вызовов. Повторите позже.',
  UNKNOWN_TOOL: 'Команда не найдена.',
  ABORTED: 'Клиент прервал вызов.',
  TIMEOUT: 'Вызов занял больше 30 секунд.',
  INTERNAL: 'Не удалось выполнить команду.',
}

export function failureResult(log: AgentCallInput, code: string, explanation?: string, validationReason?: string): McpToolResult {
  log.code = code
  log.reason = validationReason ?? reasons[code] ?? 'Не удалось выполнить команду.'
  log.outcome = code === 'TIMEOUT' ? 'timeout' : code === 'ABORTED' ? 'aborted' : 'error'
  return { isError: true, value: { code, message: explanation ?? log.reason } }
}

export async function executeAgentTool(
  account: AgentAccount, key: AgentScope['key'], input: unknown, signal: AbortSignal, log: AgentCallInput,
  revalidate: () => Promise<AgentScope['key']>,
): Promise<McpToolResult> {
  const tool = knownTools.get(log.tool)
  if (!tool) {
    log.tool = 'unknown'
    return { ...failureResult(log, 'UNKNOWN_TOOL'), unknownTool: true }
  }
  log.collectionId = tableId(input)
  // В очереди владелец мог разрешить правки. Если доступа всё ещё нет, соединение не нужно.
  const current = tool.write && key.access !== 'write' ? await revalidate() : key
  if (tool.write && current.access !== 'write') return failureResult(log, 'READ_ONLY')
  if (containsAgentToken(JSON.stringify(input))) {
    return failureResult(log, 'VALIDATION', 'Передавайте ключ только в заголовке Authorization.', 'ключ в аргументах')
  }
  const scope: AgentScope = { kind: 'agent', key: current, sectionId: null }
  const { pool, timeZone } = account
  // Таймер Web Push и другие слушатели не должны наследовать соединение команды.
  const onCommit = AsyncLocalStorage.bind(account.onCommit)
  const { clientId = randomUUID(), ...args } = tool.write ? parse(writeArgs, input) : {}
  if ('photos' in args || 'reply' in args) {
    return failureResult(log, 'VALIDATION', 'Параметры photos и reply доступны только в чате.', 'параметр доступен только в чате')
  }
  const value = await asAgent({ pool, scope, write: tool.write, signal }, async () => {
    if (tool.write && log.tool !== 'removeChart' && !(log.tool === 'saveNote' && args.remove === true)) {
      try { await checkWriteQuota(pool, operations.safeParse(args.commands).data) }
      catch (error) {
        if (!(error instanceof HttpError) || error.code !== 'QUOTA') throw error
        // Подтверждённую ранее квитанцию можно прочитать и при заполненной базе.
        scope.quotaError = error
      }
    }
    // Пока вызов ждал места, соединения или проверки квоты, владелец мог отозвать ключ.
    scope.key = await revalidate()
    signal.throwIfAborted()
    if (tool.write && scope.key.access !== 'write') throw new HttpError(403, 'READ_ONLY', reasons.READ_ONLY!)
    // В «Медленные» попадает работа инструмента без ожидания места и соединения.
    const started = performance.now()
    try {
      return await tool.invoke(tool.write ? args : input, {
        pool, scope, timeZone, source: 'agent:' + log.tool, clientId, now: log.startedAt, onCommit,
        reportGap: gap => { log.gap = gap },
      })
    }
    finally { log.durationMs = Math.round(performance.now() - started) }
  })
  if (!tool.write) return { value }
  if (!value || typeof value !== 'object' || !('groupId' in value) || typeof value.groupId !== 'string') {
    throw new Error('В результате правки нет группы изменений.')
  }
  log.groupId = value.groupId || undefined
  return { value: { ...value, clientId } }
}

export function agentFailure(log: AgentCallInput, error: unknown, signal: AbortSignal) {
  if (signal.aborted) return failureResult(log, signal.reason.name === 'TimeoutError' ? 'TIMEOUT' : 'ABORTED')
  if (error instanceof HttpError || (error instanceof EngineError && error.code !== 'DATABASE')) {
    const failure = failureResult(log, error.code, error.message, error instanceof EngineError ? error.validationReason : undefined)
    if (error instanceof EngineError && error.code === 'VALIDATION' && error.details.blocked) {
      failure.value = { code: error.code, message: error.message, details: error.details }
    }
    return failure
  }
  logFailure('команда агента', error)
  return failureResult(log, 'INTERNAL')
}
