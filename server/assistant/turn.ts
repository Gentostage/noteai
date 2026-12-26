import type { Pool } from 'pg'
import type { ChatScope } from '../../shared/chat'
import type { ChatStep } from '../db/schema'
import { describeCatalog, EngineError, listCharts, listRules } from '../engine'
import { smallDirectories } from './directories'
import { changesByMessage } from './feed'
import { instructions, turnData } from './prompt'
import { checkedTransitions, confirmationId, isDestination, type Forwarded } from './proposals'
import { ContextLimitError, maxContextSize, ModelError, type ModelInput, type ModelProvider, type ModelReply, type ToolResult } from './provider'
import { callTool, compactCatalog, isWriteTool, specs } from './tools'
import { trackModelRequests } from './usage'
import { toolFailure } from './tool-error'
import { callKey, previousAttempts } from './retry'
import { ruleContext } from './rule-context'
import { declinedRules, type OfferRule } from './rule-suggestions'

type Turn = {
  pool: Pool
  provider: ModelProvider
  message: { id: string, text: string, clientId?: string | null }
  scope: ChatScope
  history: ModelInput['history']
  timeZone: string
  currency: string
  now?: Date
  forwarded?: (parts: Forwarded[]) => void
  offer?: OfferRule
  signal: AbortSignal
  requestTimeoutMs?: number
  onStep: (step: ChatStep, changed: boolean) => Promise<void>
}

const maxSteps = 20
const maxReads = 60
const maxWrites = 20
const maxFailures = 3
export const failedAction = 'Не удалось записать.'
const maxText = 12000
const maxToolSize = 64000
const staticSize = Buffer.byteLength(instructions) + Buffer.byteLength(JSON.stringify(specs))
const notSaved = 'Не записано. В журнале нет подтверждения изменения.'
const correctWrite = `NOT_SAVED. В журнале этого хода нет ни одного изменения. Предыдущее подтверждение отклонено.
Если пользователь просил действие, выполни его подходящим инструментом и дождись успеха. Для записи будущего события сохрани дату и время в таблице. Если нужны данные, задай один вопрос с видом clarification. Не подменяй действие сменой вида ответа. Вопрос пользователя сам по себе не даёт разрешения на запись.`

// Дополнительная проверка явных утверждений от первого лица, если модель ошиблась и в kind.
const claimsWrite = /(?:^|[.!?\n]\s*)(?:(?:я|уже|успешно|готово)[\s,.:!—-]+)*(?:запланировал|записал|сохранил|добавил|создал|вн[её]с|поставил|назначил|изменил|переименовал|исправил|обновил|удалил|убрал|отменил|запомнил|забыл)(?:а|и)?(?!\p{L})/iu

async function waitForModel<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  const interrupted = Promise.withResolvers<never>()
  const cancel = () => interrupted.reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    // Провайдер мог синхронно прервать запрос ещё до установки обработчика.
    if (signal.aborted) cancel()
    return await Promise.race([interrupted.promise, pending])
  }
  finally {
    signal.removeEventListener('abort', cancel)
  }
}

export async function runTurn(turn: Turn): Promise<ModelReply> {
  const { pool, provider, history, message, signal, timeZone, scope } = turn
  const now = turn.now ?? new Date()
  const context = { pool, scope }
  const [catalog, charts, visibleRules, proposalId, previous, declined] = await Promise.all([
    describeCatalog(context), listCharts(context), listRules({ ...context, onlyEnabled: true }), confirmationId(pool, scope, message),
    previousAttempts(pool, scope.chatId, message.clientId), declinedRules(pool, scope),
  ])
  const rules = ruleContext(visibleRules)
  const backToHome = (): ModelReply => ({
    kind: 'answer', text: `Это не про «${catalog.sections[0]?.name ?? 'этот раздел'}».`,
    transitions: [{ sectionId: null, draft: message.text }],
  })
  const applied = previous.map(({ groupId, schemaVersion, refs }) => ({ groupId, schemaVersion, refs }))
  const priorGroupIds = applied.map(group => group.groupId)
  // Повтор той же команды в этом ходе возвращает её первый результат, включая ID и версию записи в памяти.
  const completed = new Map<string, object>()
  for (const { clientId, ...result } of previous) completed.set(clientId.slice(clientId.lastIndexOf(':') + 1), result)
  const alreadyApplied = applied.length ? applied : undefined
  const data = turnData(timeZone, now, turn.currency, scope.sectionId, scope.sectionId ? {
    catalog, charts, rules, declinedRules: declined, alreadyApplied, directories: await smallDirectories(pool, catalog, timeZone, scope),
  } : {
    catalog: compactCatalog(catalog), rules, declinedRules: declined, proposalId, alreadyApplied,
    charts: charts.map(({ id, title, sectionId }) => ({ id, title, sectionId })),
  })
  // До появления usage используем верхнюю оценку по байтам UTF-8. Новый чат поможет
  // только тогда, когда данные и последнее сообщение помещаются сами по себе.
  const baseSize = staticSize + Buffer.byteLength(data)
  if (baseSize + Buffer.byteLength(message.text) + 16 > maxContextSize) {
    throw new ModelError('Для этого сообщения слишком велики каталог и память. Сократите их или выберите другой раздел.')
  }
  const historySize = history.reduce((size, item) => size + Buffer.byteLength(item.content) + 16, 0)
  if (baseSize + historySize > maxContextSize) throw new ContextLimitError()
  signal.throwIfAborted()
  const session = provider.start({
    instructions, data, history, tools: specs,
    beginRequest: trackModelRequests(pool, message.id),
  })
  let results: ToolResult[] = []
  let replayed = false
  let failures = 0
  const failedWrites = new Set<string>()
  let deniedTool: string | undefined
  let feedback: string | undefined
  let rejected = false
  let requiredSection: string | undefined
  let reads = 0
  let writes = 0
  const seen = new Set<string>()
  for (let i = 0; i < maxSteps; i++) {
    signal.throwIfAborted()
    let draftSize = 0
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(turn.requestTimeoutMs ?? 150_000)])
    const response = await waitForModel(session.step({
      signal: requestSignal, results, feedback, maxOutputTokens: 16_384,
      onText(delta) {
        requestSignal.throwIfAborted()
        // Экранированный символ JSON может занимать шесть позиций.
        draftSize += delta.length
        if (draftSize > maxText * 6 + 128) throw new ModelError('Превышен размер ответа модели.')
      },
    }), requestSignal).catch((error) => {
      if (requestSignal.aborted && !signal.aborted) throw new ModelError('Истекло время ожидания ответа модели.')
      throw error
    })
    signal.throwIfAborted()
    feedback = undefined
    results = []
    // У согласия есть ровно одно назначение. Даже разрешённая Главной
    // настройка не должна выполняться вместо подтверждения отправки.
    if (proposalId && (response.calls.length !== 1 || response.calls[0]?.name !== 'confirmProposal')) {
      if (i > 0 || response.calls.length > 1) {
        throw new ModelError('Нет подтверждения отправки. Проверьте предложение и нажмите «Отправить».')
      }
      feedback = 'Вызывать можно только confirmProposal с proposalId из данных этого хода. Отправка не подтверждена.'
      results = response.calls.map(({ id }) => ({ id, output: JSON.stringify({ error: feedback }) }))
      continue
    }
    if (!response.calls.length) {
      const { reply } = response
      if (!reply) throw new ModelError('Модель вернула пустой ответ.')
      if (reply.text.length > maxText) throw new ModelError('Превышен размер ответа модели.')
      const requested = reply.transitions?.length ? reply.transitions
        : requiredSection ? [{ sectionId: requiredSection, draft: message.text }] : []
      const transitions = await checkedTransitions(pool, scope, message.text, requested)
      // Ошибка инструмента не говорит о теме сообщения. Даже если модель
      // после отказа выбрала переход, не подменяем ошибку советом сменить чат.
      if ((failures || rejected) && ((scope.sectionId && transitions.length)
        || /^это не про(?:\s|[«"]|$)/iu.test(reply.text.trim()))) throw new ModelError(failedAction)
      if (deniedTool && reply.kind !== 'clarification') throw new ModelError(failedAction)
      const parts = transitions.filter(isDestination)
      if (!reply.text.trim() && !transitions.length) throw new ModelError('Модель вернула пустой ответ.')
      const logged = (await changesByMessage(pool, [message.id], timeZone)).get(message.id)
      signal.throwIfAborted()
      // Настройка раздела в этом же ходе подтверждается журналом. Для фактов
      // показываем только проверенные адреса и тексты отправки.
      if (parts.length) return { kind: logged?.changes.length ? 'saved' : 'answer', text: '', transitions: parts }
      if (logged?.changes.length) {
        const question = reply.kind === 'clarification' && reply.text.trimEnd().endsWith('?') ? '\n' + reply.text : ''
        if (failedWrites.size && !question) throw new ModelError('Не удалось выполнить все изменения.')
        if (logged.onlyNewRules) {
          const titles = logged.entries.flatMap(({ after }) => 'text' in after && after.title ? ['«' + after.title + '»'] : [])
          const what = logged.changes.length === 1 ? 'запись' : 'записи'
          return { kind: 'saved', transitions, text: `Сохранил ${what} в памяти ${titles.join(', ')}.${question}` }
        }
        // Повторная команда при уже зафиксированном изменении создаст дубликат.
        let text = logged.changes.slice(0, 3).join('\n')
        if (reply.kind === 'saved' && reply.text.trim()) text = reply.text
        return { kind: 'saved', transitions, text: text + question }
      }
      if (scope.sectionId && transitions.length) return backToHome()
      const claimsChange = reply.kind === 'saved' || claimsWrite.test(reply.text.replaceAll('*', '').trim())
      if (rejected) {
        if (!claimsChange && reply.kind === 'clarification' && reply.text.trimEnd().endsWith('?')) {
          return { kind: 'clarification', text: `Не записано. ${reply.text}` }
        }
        throw new ModelError(notSaved)
      }
      if (!claimsChange) return { kind: reply.kind, text: reply.text, ...(transitions.length ? { transitions } : {}) }
      if (replayed) return { kind: 'answer', text: 'Уже применено. Новых изменений нет.' }
      if (i + 1 >= maxSteps) throw new ModelError(notSaved)
      rejected = true
      feedback = correctWrite
      continue
    }
    for (const call of response.calls) {
      signal.throwIfAborted()
      if (call.arguments.length > maxToolSize) throw new ModelError('Превышен размер команды.')
      const write = isWriteTool(call.name)
      if (write ? ++writes > maxWrites : ++reads > maxReads) {
        throw new ModelError(write ? 'Превышен лимит команд изменения.' : 'Превышен лимит чтения данных.')
      }
      if (seen.has(call.id)) throw new ModelError('Модель повторила идентификатор вызова.')
      seen.add(call.id)
      let step: ChatStep
      let changed = false
      try {
        const key = callKey(call)
        const prior = key ? completed.get(key) : undefined
        if (prior) replayed = true
        const outcome = prior
          ? { changed: false, result: { ...prior, alreadyApplied: true } }
          : await callTool(call, {
              pool, scope, timeZone, now, source: message.text, messageId: message.id,
              clientId: `chat:${message.id}:${reads + writes}:${key}`, retryGroupIds: priorGroupIds,
              forwarded: turn.forwarded,
              offer: turn.offer,
            })
        if (outcome.result && typeof outcome.result === 'object' && 'groupId' in outcome.result && !outcome.result.groupId) {
          replayed = true
        }
        if (call.name === deniedTool) deniedTool = undefined
        failedWrites.delete(call.name)
        changed = outcome.changed
        if (changed && (call.name === 'applyPlan' || call.name === 'saveNote') && outcome.result && typeof outcome.result === 'object'
          && 'groupId' in outcome.result && typeof outcome.result.groupId === 'string') {
          completed.set(key, outcome.result)
          if (call.name === 'applyPlan') priorGroupIds.push(outcome.result.groupId)
        }
        step = { name: call.name, ok: true, result: outcome.result }
        if (!changed && JSON.stringify(step.result).length > maxToolSize) {
          throw new EngineError('VALIDATION', 'Слишком большой результат. Уточните фильтр или уменьшите limit.')
        }
      }
      catch (error) {
        if (!(error instanceof EngineError) || error.code === 'DATABASE') throw error
        if (error.code === 'SECTION_REQUIRED' && call.name === 'applyPlan' && !scope.sectionId) {
          if (typeof error.details.sectionId === 'string') requiredSection = error.details.sectionId
          feedback = 'Не записано. Для фактов верни transitions с дословной частью фразы на каждый раздел. Не повторяй запись.'
        }
        if (error.code === 'SCOPE_VIOLATION') deniedTool = call.name
        if (write) failedWrites.add(call.name)
        failures++
        step = { name: call.name, ok: false, result: { error: await toolFailure(pool, call.name, error) } }
      }
      await turn.onStep(step, changed)
      if (step.ok && call.name === 'confirmProposal') {
        const { sent, failed } = step.result as { sent: number, failed: number }
        return { kind: 'answer', text: !sent ? 'Не удалось отправить.' : failed ? 'Часть сообщений отправлена.' : 'Отправлено.' }
      }
      if (failures >= maxFailures) throw new ModelError(failedAction)
      results.push({ id: call.id, output: JSON.stringify(step.result) })
    }
  }
  throw new ModelError(deniedTool ? failedAction : 'Превышен лимит шагов одного сообщения.')
}
