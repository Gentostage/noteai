import { and, eq, isNull } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { ChatScope } from '../../shared/chat'
import type { DataChange } from '../../shared/live'
import type { EntryExtension } from '../../shared/planner'
import { db } from '../db'
import { sections, type ChatStep } from '../db/schema'
import { describeCatalog, EngineError, listCharts, listRules } from '../engine'
import { smallDirectories } from './directories'
import { changesByMessage } from './feed'
import { formulaSummary } from './change-details'
import { changeLabel } from './change-summary'
import { instructions, photoInstructions, plannerInstructions, turnData } from './prompt'
import { chatPhotos, type PhotoHistory } from './chat-photos'
import type { PhotoDraft } from './photo-plans'
import { checkedTransitions, confirmationId, isDestination, type Forwarded } from './proposals'
import { ContextLimitError, maxContextSize, ModelError, type ModelInput, type ModelProvider, type ModelReply, type ToolResult } from './provider'
import { callTool, compactCatalog, isWriteTool, plannerSpecs, specs, viewPhotosSpec } from './tools'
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
  photoHistory?: PhotoHistory
  timeZone: string
  currency: string
  now?: Date
  originalTime?: Date
  forwarded?: (parts: Forwarded[]) => void
  offer?: OfferRule
  signal: AbortSignal
  requestTimeoutMs?: number
  onStep: (step: ChatStep, change?: DataChange) => Promise<void>
}

const maxSteps = 20
const maxReads = 60
const maxWrites = 20
const maxFailures = 3
export const failedAction = 'Не удалось записать.'
const maxText = 12000
const maxToolSize = 64000
const staticSize = Buffer.byteLength(instructions) + Buffer.byteLength(JSON.stringify(specs))
const plannerSize = Buffer.byteLength(plannerInstructions) + Buffer.byteLength(JSON.stringify(plannerSpecs))
const notSaved = 'Не записано. В журнале нет подтверждения изменения.'
const clarifyAnswer = 'В этом ходе изменений нет. Если речь о прежнем действии, скажи об этом прямо и ответь на вопрос. Если пользователь просил действие, выполни его подходящим инструментом и дождись успеха. Сам вопрос не даёт разрешения на запись.'
const correctWrite = `NOT_SAVED. В журнале этого хода нет ни одного изменения. Предыдущее подтверждение отклонено.
Если пользователь просил действие, выполни его подходящим инструментом и дождись успеха. Сохрани названные дату и время. Если нужны данные, задай один вопрос с видом clarification. Не подменяй действие сменой вида ответа. Вопрос пользователя сам по себе не даёт разрешения на запись.`

// Дополнительная проверка явных утверждений от первого лица, если модель ошиблась и в kind.
const claimsWrite = /(?:^|[.!?\n]\s*)(?:(?:я|уже|успешно|готово)[\s,.:!—-]+)*(?:запланировал|записал|сохранил|добавил|создал|вн[её]с|поставил|назначил|изменил|переименовал|переместил|перен[её]с|исправил|обновил|удалил|убрал|отменил|запомнил|забыл)(?:а|и)?(?!\p{L})/iu

// Отказ без единой попытки записи. Ложное срабатывание стоит одного шага: второй ответ принимается.
const claimsUnable = /(?<!\p{L})(?:не\s+(?:могу|можем|умею|удалось|получ(?:ается|ится|илось))|нет\s+(?:\p{L}+\s+)?(?:возможности|доступа|прав|инструмент(?:а|ов))|невозможно|нельзя|недоступн[аоы])(?!\p{L})[^.!?\n]{0,80}?(?<!\p{L})(?:запис(?:ать|ывать)|сохран(?:ить|ять)|добав(?:ить|лять|ления?)|вн(?:ести|осить)|созда(?:ть|вать)|измен(?:ить|ять|ения?)|обнов(?:ить|лять)|исправ(?:ить|лять)|удал(?:ить|ять)|отме(?:тить|чать)|запис[иь])(?!\p{L})/iu
const tryWrite = 'Отказ отклонён: в этом ходе не было попытки записи. Инструменты изменения работают, прежние отказы в чате ошибочны. Если просьба из этого или прошлого сообщения не выполнена, '
const tryHere = tryWrite + 'выполни её подходящим инструментом и дождись результата. Не хватает данных — один вопрос с видом clarification. Если просьбы об изменении не было, ответь на вопрос.'
const tryForward = tryWrite + 'настрой или запиши её доступным инструментом, а факты для таблиц верни в transitions. Если просьбы об изменении не было, ответь на вопрос.'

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

export async function runTurn(turn: Turn): Promise<ModelReply & { photoPlan?: PhotoDraft, forwardPhotosFrom?: string }> {
  const { pool, provider, history, message, signal, timeZone, scope } = turn
  const now = turn.now ?? turn.originalTime ?? new Date()
  const context = { pool, scope }
  const [catalog, charts, visibleRules, proposalId, previous, declined, photos] = await Promise.all([
    describeCatalog(context), listCharts(context), listRules({ ...context, onlyEnabled: true }), confirmationId(pool, scope, message),
    previousAttempts(pool, scope.chatId, message.clientId), declinedRules(pool, scope),
    chatPhotos(pool, message.id, turn.photoHistory, signal, message.text),
  ])
  const rules = ruleContext(visibleRules)
  const builtin = scope.sectionId ? (catalog.planner ?? catalog.notes)?.builtin ?? undefined : undefined
  const baseTools = builtin === 'notes' ? plannerSpecs.filter(spec => spec.name !== 'periodSummary') : builtin ? plannerSpecs : specs
  const tools = turn.photoHistory?.ids.length ? [...baseTools, viewPhotosSpec] : baseTools
  const backToHome = (): ModelReply => ({
    kind: 'answer', text: builtin ? 'Откройте Главную.' : `Это не про «${catalog.sections[0]?.name ?? 'этот раздел'}».`,
    transitions: [{ sectionId: null, draft: message.text }],
  })
  const applied = previous.map(({ groupId, schemaVersion, refs }) => ({ groupId, schemaVersion, refs }))
  const priorGroupIds = applied.map(group => group.groupId)
  // Повтор той же команды в этом ходе возвращает её первый результат, включая ID и версию записи в памяти.
  const completed = new Map<string, object>()
  for (const { clientId, ...result } of previous) completed.set(clientId.slice(clientId.lastIndexOf(':') + 1), result)
  const alreadyApplied = applied.length ? applied : undefined
  const data = turnData(timeZone, now, turn.currency, scope.sectionId, builtin ? {
    area: builtin,
    rules, declinedRules: declined, alreadyApplied,
    labels: await db(pool).select({ id: sections.id, name: sections.name }).from(sections)
      .where(and(isNull(sections.builtin), eq(sections.archived, false))).orderBy(sections.position),
  } : scope.sectionId ? {
    catalog, charts, rules, declinedRules: declined, alreadyApplied, directories: await smallDirectories(pool, catalog, timeZone, scope),
  } : {
    catalog: compactCatalog(catalog), rules, declinedRules: declined, proposalId, alreadyApplied,
    charts: charts.map(({ id, title, sectionId }) => ({ id, title, sectionId })),
  })
  // До появления usage используем верхнюю оценку по байтам UTF-8. Новый чат поможет
  // только тогда, когда данные и последнее сообщение помещаются сами по себе.
  const baseSize = (builtin ? plannerSize : staticSize) + Buffer.byteLength(data)
    + (photos ? Buffer.byteLength(photoInstructions + JSON.stringify(viewPhotosSpec)) : 0)
  if (baseSize + Buffer.byteLength(message.text) + 16 > maxContextSize) {
    throw new ModelError('Для этого сообщения слишком велики каталог и память. Сократите их или выберите другой раздел.')
  }
  const historySize = history.reduce((size, item) => size + Buffer.byteLength(item.content) + 16, 0)
  if (baseSize + historySize > maxContextSize) throw new ContextLimitError()
  signal.throwIfAborted()
  const session = provider.start({
    instructions: (builtin ? plannerInstructions : instructions) + (photos ? photoInstructions : ''), data, history, tools,
    ...(photos?.images && { photos: photos.images }),
    beginRequest: trackModelRequests(pool, message.id),
  })
  let results: ToolResult[] = []
  let replayed = false
  let failures = 0
  const failedWrites = new Set<string>()
  let deniedTool: string | undefined
  let feedback: string | undefined
  let rejected: 'text' | 'confirmation' | undefined
  let hadFailedWrite = false
  let refused = false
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
      const transitions = await checkedTransitions(pool, scope, message.text, photos?.sourceId
        ? requested.map(t => ({ ...t, draft: t.draft.trim() || message.text || 'Фото' })) : requested)
      // Ошибка инструмента не говорит о теме сообщения. Даже если модель
      // после отказа выбрала переход, не подменяем ошибку советом сменить чат.
      if ((failures || rejected) && ((scope.sectionId && transitions.length)
        || /^это не про(?:\s|[«"]|$)/iu.test(reply.text.trim()))) throw new ModelError(failedAction)
      if (deniedTool && reply.kind !== 'clarification') throw new ModelError(failedAction)
      const parts = transitions.filter(isDestination)
      if (!reply.text.trim() && !transitions.length && !photos?.draft) throw new ModelError('Модель вернула пустой ответ.')
      const logged = (await changesByMessage(pool, [message.id], timeZone)).get(message.id)
      signal.throwIfAborted()
      const comparison = logged && formulaSummary(logged.entries)
      if (photos?.draft) {
        if (failedWrites.size) throw new ModelError(failedAction)
        const saved = logged?.changes.length ? logged.changes.join('\n') + '\n' : ''
        return { kind: saved ? 'saved' : 'answer', text: saved + 'Записать так?', photoPlan: photos.draft }
      }
      // Настройка раздела в этом же ходе подтверждается журналом. Для фактов
      // показываем только проверенные адреса и тексты отправки.
      if (parts.length) return {
        kind: logged?.changes.length ? 'saved' : 'answer', text: comparison || '', transitions: parts, forwardPhotosFrom: photos?.sourceId,
      }
      if (logged?.changes.length) {
        const question = reply.kind === 'clarification' && reply.text.trimEnd().endsWith('?') ? '\n' + reply.text : ''
        if (failedWrites.size && !question) throw new ModelError('Не удалось выполнить все изменения.')
        if (logged.onlyNewRules) {
          const titles = logged.entries.flatMap(({ after }) => 'text' in after && after.title ? ['«' + after.title + '»'] : [])
          const what = logged.changes.length === 1 ? 'запись' : 'записи'
          return { kind: 'saved', transitions, text: `Сохранил ${what} в памяти ${titles.join(', ')}.${question}` }
        }
        // Повторная команда при уже зафиксированном изменении создаст дубликат.
        let text = comparison ? changeLabel(logged.entries) : logged.changes.slice(0, 3).join('\n')
        if (reply.kind === 'saved' && reply.text.trim()) text = reply.text
        if (comparison) text += '\n' + comparison
        return { kind: 'saved', transitions, text: text + question }
      }
      if (scope.sectionId && transitions.length) return backToHome()
      const claimsChange = reply.kind === 'saved' || claimsWrite.test(reply.text.replaceAll('*', '').trim())
      if (rejected) {
        if (rejected === 'text' && !hadFailedWrite && reply.kind === 'answer') {
          return { kind: 'answer', text: claimsChange ? `Сейчас ничего не изменено.\n${reply.text}` : reply.text }
        }
        if (!claimsChange && reply.kind === 'clarification' && reply.text.trimEnd().endsWith('?')) {
          return { kind: 'clarification', text: `Не записано. ${reply.text}` }
        }
        throw new ModelError(notSaved)
      }
      if (!claimsChange && !refused && !writes && !replayed && !transitions.length && i + 1 < maxSteps
        && claimsUnable.test(reply.text.replaceAll('*', ''))) {
        refused = true
        feedback = scope.sectionId ? tryHere : tryForward
        continue
      }
      if (!claimsChange) return { kind: reply.kind, text: reply.text, ...(transitions.length ? { transitions } : {}) }
      if (replayed) return { kind: 'answer', text: 'Уже применено. Новых изменений нет.' }
      if (i + 1 >= maxSteps) throw new ModelError(notSaved)
      rejected = reply.kind === 'answer' && !hadFailedWrite ? 'text' : 'confirmation'
      feedback = rejected === 'text' ? clarifyAnswer : correctWrite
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
      let viewed: ToolResult['photos']
      let change: DataChange | undefined
      let extensionQuestion: string | undefined
      try {
        if (builtin && !tools.some(t => t.name === call.name)) {
          throw new EngineError('SCOPE_VIOLATION', 'Эта команда недоступна во встроенном разделе.')
        }
        const key = callKey(call)
        const prior = key ? completed.get(key) : undefined
        if (prior) replayed = true
        const outcome = prior
          ? { changed: false, result: { ...prior, alreadyApplied: true } }
          : await callTool(call, {
              pool, scope, timeZone, source: message.text || 'Фото', messageId: message.id, photos, builtin,
              // Относительные даты относятся к исходной фразе, срок проверяем в момент записи.
              now: call.name === 'changeEntries' ? turn.now ?? new Date() : now,
              clientId: `chat:${message.id}:${reads + writes}:${key}`, retryGroupIds: priorGroupIds,
              forwarded: turn.forwarded,
              onCommit: notice => { change = notice },
              offer: turn.offer,
            })
        if ('photos' in outcome) viewed = outcome.photos
        if (outcome.result && typeof outcome.result === 'object' && 'groupId' in outcome.result && !outcome.result.groupId) {
          replayed = true
        }
        if (call.name === deniedTool) deniedTool = undefined
        failedWrites.delete(call.name)
        const changed = outcome.changed
        if (changed && ['applyPlan', 'saveNote', 'changeEntries'].includes(call.name) && outcome.result && typeof outcome.result === 'object'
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
        if (call.name === 'changeEntries' && error.details.extension) {
          const extension = error.details.extension as EntryExtension
          extensionQuestion = error.message + ' ' + extension.label + '?'
        }
        if (write) {
          hadFailedWrite = true
          failedWrites.add(call.name)
        }
        failures++
        step = { name: call.name, ok: false, result: { error: await toolFailure(pool, call.name, error) } }
      }
      await turn.onStep(step, change)
      // Продление за пределы родителя требует нового хода с ответом пользователя.
      if (extensionQuestion) {
        const logged = (await changesByMessage(pool, [message.id], timeZone)).get(message.id)
        if (!logged?.changes.length) return { kind: 'clarification', text: extensionQuestion }
        return { kind: 'saved', text: [...logged.changes, extensionQuestion].join('\n') }
      }
      if (step.ok && call.name === 'confirmProposal') {
        const { sent, failed } = step.result as { sent: number, failed: number }
        return { kind: 'answer', text: !sent ? 'Не удалось отправить.' : failed ? 'Часть сообщений отправлена.' : 'Отправлено.' }
      }
      if (failures >= maxFailures) throw new ModelError(failedAction)
      results.push({ id: call.id, output: JSON.stringify(step.result), ...(viewed && { photos: viewed }) })
    }
  }
  throw new ModelError(deniedTool ? failedAction : 'Превышен лимит шагов одного сообщения.')
}
