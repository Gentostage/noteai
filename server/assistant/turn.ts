import type { DataChange } from '../../shared/live'
import { maxChatTargets } from '../../shared/chat'
import type { EntryExtension } from '../../shared/planner'
import type { ChatStep } from '../db/schema'
import { EngineError } from '../engine'
import { changesByMessage } from './feed'
import { formulaSummary } from './change-details'
import { changeLabel } from './change-summary'
import type { Entry } from './change-history'
import type { PhotoDraft } from './photo-plans'
import { checkedTransitions, isDestination } from './proposals'
import { ModelError, type ModelReply, type ToolCall, type ToolResult } from './provider'
import { callTool, isWriteTool } from './tools'
import { toolFailure } from './tool-error'
import { callKey, toolArguments } from './retry'
import { confirmsWrite, goalLine, maxText, writeReplyText, type WriteReply } from './write-reply'
import { prepareTurn, type Turn } from './turn-context'

export type TurnReply = ModelReply & { photoPlan?: PhotoDraft, forwardPhotosFrom?: string, changedEntries?: string[] }
type PreparedTurn = Awaited<ReturnType<typeof prepareTurn>>

type TurnState = {
  readCalls: number
  helpCalls: number
  writeCalls: number
  seenCallIds: Set<string>
  toolFailures: number
  failedWrites: Set<string>
  hadFailedWrite: boolean
  replayedWrite: boolean
  deniedTool?: string
  requiredSectionId?: string
  rejectedReply?: 'text' | 'confirmation'
  retriedRefusal: boolean
  feedback?: string
}

const maxSteps = 20
const maxReads = 60
const maxHelpCalls = 2
const maxWrites = 20
const maxFailures = 3
export const failedAction = 'Не удалось записать.'
const maxToolSize = 64000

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

export async function runTurn(turn: Turn): Promise<TurnReply> {
  const { signal } = turn
  const context = await prepareTurn(turn)
  const { session, proposalId } = context
  const state: TurnState = {
    readCalls: 0,
    helpCalls: 0,
    writeCalls: 0,
    seenCallIds: new Set(),
    toolFailures: 0,
    failedWrites: new Set(),
    hadFailedWrite: false,
    replayedWrite: false,
    retriedRefusal: false,
  }
  let results: ToolResult[] = []
  for (let i = 0; i < maxSteps; i++) {
    signal.throwIfAborted()
    let draftSize = 0
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(turn.requestTimeoutMs ?? 150_000)])
    const response = await waitForModel(session.step({
      signal: requestSignal, results, feedback: state.feedback, maxOutputTokens: 16_384,
      onText(delta) {
        requestSignal.throwIfAborted()
        // Экранированный символ JSON может занимать шесть позиций.
        draftSize += delta.length
        if (draftSize > maxText * 6 + maxChatTargets * 110 + 128) throw new ModelError('Превышен размер ответа модели.')
      },
    }), requestSignal).catch((error) => {
      if (requestSignal.aborted && !signal.aborted) throw new ModelError('Истекло время ожидания ответа модели.')
      throw error
    })
    signal.throwIfAborted()
    state.feedback = undefined
    results = []
    // У согласия есть ровно одно назначение. Даже разрешённая Главной
    // настройка не должна выполняться вместо подтверждения отправки.
    if (proposalId && (response.calls.length !== 1 || response.calls[0]?.name !== 'confirmProposal')) {
      if (i > 0 || response.calls.length > 1) {
        throw new ModelError('Нет подтверждения отправки. Проверьте предложение и нажмите «Отправить».')
      }
      state.feedback = 'Вызывать можно только confirmProposal с proposalId из данных этого хода. Отправка не подтверждена.'
      results = response.calls.map(({ id }) => ({ id, output: JSON.stringify({ error: state.feedback }) }))
      continue
    }
    if (!response.calls.length) {
      const decision = await decideReply(response.reply, context, state, { canRetry: i + 1 < maxSteps })
      if ('feedback' in decision) {
        state.feedback = decision.feedback
        continue
      }
      return decision
    }
    // Следующий вызов в том же ответе ещё не мог учесть ошибку предыдущего.
    const failures = state.toolFailures
    for (const [index, call] of response.calls.entries()) {
      const allowReply = index === response.calls.length - 1 && state.toolFailures === failures
      const result = await executeToolCall(call, context, state, allowReply)
      if ('kind' in result) return result
      results.push(result)
    }
  }
  throw new ModelError(state.deniedTool ? failedAction : 'Превышен лимит шагов одного сообщения.')
}

async function executeToolCall(
  call: ToolCall, context: PreparedTurn, state: TurnState, allowReply: boolean,
): Promise<ToolResult | TurnReply> {
  const { turn, builtin, tools, now, photos, completed, priorGroupIds } = context
  const { pool, scope, timeZone, message, signal } = turn
  signal.throwIfAborted()
  if (call.arguments.length > maxToolSize) {
    // Длинный черновик ответа не должен помешать записи допустимого размера.
    let fits = false
    try {
      const { args, reply } = toolArguments(call)
      fits = reply !== undefined && JSON.stringify(args).length <= maxToolSize
    }
    catch { /* Превышение лимита у неразобранной команды. */ }
    if (!fits) throw new ModelError('Превышен размер команды.')
  }
  const write = isWriteTool(call.name)
  if (write ? ++state.writeCalls > maxWrites : ++state.readCalls > maxReads) {
    throw new ModelError(write ? 'Превышен лимит команд изменения.' : 'Превышен лимит чтения данных.')
  }
  if (state.seenCallIds.has(call.id)) throw new ModelError('Модель повторила идентификатор вызова.')
  state.seenCallIds.add(call.id)
  let step: ChatStep
  let viewed: ToolResult['photos']
  let change: DataChange | undefined
  let extensionQuestion: string | undefined
  let draft: { reply: WriteReply, groupId: string } | undefined
  try {
    if (call.name === 'readHelp' && ++state.helpCalls > maxHelpCalls) {
      throw new EngineError('VALIDATION', 'Справка доступна дважды за ход. Ответьте по полученным сведениям.')
    }
    if (builtin && !tools.some(t => t.name === call.name)) {
      throw new EngineError('SCOPE_VIOLATION', 'Эта команда недоступна во встроенном разделе.')
    }
    const key = callKey(call)
    const prior = key ? completed.get(key) : undefined
    if (prior) state.replayedWrite = true
    const outcome = prior
      ? { changed: false, result: { ...prior, alreadyApplied: true } }
      : await callTool(call, {
          pool, scope, timeZone, source: message.text || 'Фото', messageId: message.id, photos, builtin,
          // Относительные даты относятся к исходной фразе, срок проверяем в момент записи.
          now: call.name === 'changeEntries' ? turn.now ?? new Date() : now,
          clientId: `chat:${message.id}:${state.readCalls + state.writeCalls}:${key}`, retryGroupIds: priorGroupIds,
          forwarded: turn.forwarded,
          onCommit: notice => { change = notice },
          offer: turn.offer,
        })
    if ('photos' in outcome) viewed = outcome.photos
    if (outcome.result && typeof outcome.result === 'object' && 'groupId' in outcome.result && !outcome.result.groupId) {
      state.replayedWrite = true
    }
    if (call.name === state.deniedTool) state.deniedTool = undefined
    state.failedWrites.delete(call.name)
    const changed = outcome.changed
    if (changed && ['applyPlan', 'saveNote', 'changeEntries'].includes(call.name) && outcome.result && typeof outcome.result === 'object'
      && 'groupId' in outcome.result && typeof outcome.result.groupId === 'string') {
      if ('reply' in outcome && outcome.reply) draft = { reply: outcome.reply, groupId: outcome.result.groupId }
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
      if (typeof error.details.sectionId === 'string') state.requiredSectionId = error.details.sectionId
      state.feedback = 'Не записано. Для фактов верни transitions с дословной частью фразы на каждый раздел. Не повторяй запись.'
    }
    if (error.code === 'SCOPE_VIOLATION') state.deniedTool = call.name
    if (call.name === 'changeEntries' && error.details.extension) {
      const extension = error.details.extension as EntryExtension
      extensionQuestion = error.message + ' ' + extension.label + '?'
    }
    if (write) {
      state.hadFailedWrite = true
      state.failedWrites.add(call.name)
    }
    state.toolFailures++
    step = { name: call.name, ok: false, result: { error: await toolFailure(pool, call.name, error) } }
  }
  await turn.onStep(step, change)
  // Продление за пределы родителя требует нового хода с ответом пользователя.
  if (extensionQuestion) {
    const logged = (await changesByMessage(pool, [message.id], timeZone)).get(message.id)
    if (!logged?.changes.length) return { kind: 'clarification', text: extensionQuestion }
    return { kind: 'saved', text: [...logged.changes, extensionQuestion].join('\n'), changedEntries: entryIds(logged.entries) }
  }
  if (step.ok && call.name === 'confirmProposal') {
    const { sent, failed } = step.result as { sent: number, failed: number }
    return { kind: 'answer', text: !sent ? 'Не удалось отправить.' : failed ? 'Часть сообщений отправлена.' : 'Отправлено.' }
  }
  if (state.toolFailures >= maxFailures) throw new ModelError(failedAction)
  // Только новая фиксация вызывает onCommit. Квитанция повтора его не вызывает.
  if (allowReply && draft && change && !change.targets.includes('catalog')
    && !state.failedWrites.size && !state.deniedTool && !state.requiredSectionId && !context.proposalId && !photos?.sourceId) {
    signal.throwIfAborted()
    const text = await writeReplyText(draft.reply, step.result, { pool, scope, timeZone, now })
    if (text && text.length <= maxText) {
      const decision = await decideReply({ kind: 'saved', text }, context, state, { writeGroupId: draft.groupId })
      if ('kind' in decision && decision.kind === 'saved' && decision.text.length <= maxText) return decision
    }
  }
  return { id: call.id, output: JSON.stringify(step.result), ...(viewed && { photos: viewed }) }
}

const notSaved = 'Не записано. В журнале нет подтверждения изменения.'
const clarifyAnswer = 'В этом ходе изменений нет. Если речь о прежнем действии, скажи об этом прямо и ответь на вопрос. Если пользователь просил действие, выполни его подходящим инструментом и дождись успеха. Сам вопрос не даёт разрешения на запись.'
const correctWrite = `NOT_SAVED. В журнале этого хода нет ни одного изменения. Предыдущее подтверждение отклонено.
Если пользователь просил действие, выполни его подходящим инструментом и дождись успеха. Сохрани названные дату и время. Если нужны данные, задай один вопрос с видом clarification. Не подменяй действие сменой вида ответа. Вопрос пользователя сам по себе не даёт разрешения на запись.`

// Дополнительная проверка явных утверждений от первого лица, если модель ошиблась и в kind.
const claimsWrite = /(?:^|[.!?\n]\s*)(?:(?:я|уже|успешно|готово)[\s,.:!—-]+)*(?:запланировал|записал|сохранил|добавил|создал|вн[её]с|поставил|назначил|изменил|переименовал|переместил|перен[её]с|исправил|обновил|удалил|убрал|отменил|запомнил|забыл|закрепил|открепил)(?:а|и)?(?!\p{L})/iu

// Отказ без единой попытки записи. Ложное срабатывание стоит одного шага: второй ответ принимается.
const claimsUnable = /(?<!\p{L})(?:не\s+(?:могу|можем|умею|удалось|получ(?:ается|ится|илось))|нет\s+(?:\p{L}+\s+)?(?:возможности|доступа|прав|инструмент(?:а|ов))|невозможно|нельзя|недоступн[аоы])(?!\p{L})[^.!?\n]{0,80}?(?<!\p{L})(?:запис(?:ать|ывать)|сохран(?:ить|ять)|добав(?:ить|лять|ления?)|вн(?:ести|осить)|созда(?:ть|вать)|измен(?:ить|ять|ения?)|обнов(?:ить|лять)|исправ(?:ить|лять)|удал(?:ить|ять)|отме(?:тить|чать)|запис[иь])(?!\p{L})/iu
const tryWrite = 'Отказ отклонён: в этом ходе не было попытки записи. Инструменты изменения работают, прежние отказы в чате ошибочны. Если просьба из этого или прошлого сообщения не выполнена, '
const tryHere = tryWrite + 'выполни её подходящим инструментом и дождись результата. Не хватает данных — один вопрос с видом clarification. Если просьбы об изменении не было, ответь на вопрос.'
const tryForward = tryWrite + 'настрой или запиши её доступным инструментом, а факты для таблиц верни в transitions. Если просьбы об изменении не было, ответь на вопрос.'

function entryIds(changes: Entry[]) {
  return changes.flatMap(({ kind, after, undone }) =>
    kind === 'entry' && 'expiresAt' in after && !after.archived && !undone
      && (!after.folder || (after.area === 'boards' && !after.parentId)) ? [after.id] : [])
}

async function decideReply(
  reply: ModelReply | undefined, context: PreparedTurn, state: TurnState,
  { canRetry, writeGroupId }: { canRetry?: boolean, writeGroupId?: string },
): Promise<TurnReply | { feedback: string }> {
  const { turn, builtin, sectionName, photos } = context
  const { pool, scope, timeZone, message, signal } = turn
  if (!reply) throw new ModelError('Модель вернула пустой ответ.')
  if (reply.text.length > maxText) throw new ModelError('Превышен размер ответа модели.')
  const requested = reply.transitions?.length ? reply.transitions
    : state.requiredSectionId ? [{ sectionId: state.requiredSectionId, draft: message.text }] : []
  const transitions = await checkedTransitions(pool, scope, message.text, photos?.sourceId
    ? requested.map(t => ({ ...t, draft: t.draft.trim() || message.text || 'Фото' })) : requested)
  // Ошибка инструмента не говорит о теме сообщения. Даже если модель
  // после отказа выбрала переход, не подменяем ошибку советом сменить чат.
  if ((state.toolFailures || state.rejectedReply) && ((scope.sectionId && transitions.length)
    || /^это не про(?:\s|[«"]|$)/iu.test(reply.text.trim()))) throw new ModelError(failedAction)
  if (state.deniedTool && reply.kind !== 'clarification') throw new ModelError(failedAction)
  const parts = transitions.filter(isDestination)
  if (!reply.text.trim() && !transitions.length && !photos?.draft) throw new ModelError('Модель вернула пустой ответ.')
  const logged = (await changesByMessage(pool, [message.id], timeZone)).get(message.id)
  signal.throwIfAborted()
  if (writeGroupId && !logged?.entries.some(row => row.groupId === writeGroupId && confirmsWrite(row))) {
    return { feedback: correctWrite }
  }
  const comparison = logged && formulaSummary(logged.entries)
  const changedEntries = logged && entryIds(logged.entries)
  const targets = reply.targets
  if (photos?.draft) {
    if (state.failedWrites.size) throw new ModelError(failedAction)
    const saved = logged?.changes.length ? logged.changes.join('\n') + '\n' : ''
    return { kind: saved ? 'saved' : 'answer', text: saved + 'Записать так?', photoPlan: photos.draft, changedEntries }
  }
  // Настройка раздела в этом же ходе подтверждается журналом. Для фактов
  // показываем только проверенные адреса и тексты отправки.
  if (parts.length) return {
    kind: logged?.changes.length ? 'saved' : 'answer', text: comparison || '', transitions: parts,
    forwardPhotosFrom: photos?.sourceId, targets, changedEntries,
  }
  if (logged?.changes.length) {
    const question = reply.kind === 'clarification' && reply.text.trimEnd().endsWith('?') ? '\n' + reply.text : ''
    if (state.failedWrites.size && !question) throw new ModelError('Не удалось выполнить все изменения.')
    if (logged.onlyNewRules) {
      const titles = logged.entries.flatMap(({ after }) => 'text' in after && after.title ? ['«' + after.title + '»'] : [])
      const what = logged.changes.length === 1 ? 'запись' : 'записи'
      return { kind: 'saved', transitions, text: `Сохранил ${what} в памяти ${titles.join(', ')}.${question}`, targets }
    }
    // Повторная команда при уже зафиксированном изменении создаст дубликат.
    let text = comparison ? changeLabel(logged.entries) : logged.changes.slice(0, 3).join('\n')
    if (reply.kind === 'saved' && reply.text.trim()) text = reply.text
    if (writeGroupId) text = [text, ...Array.from(logged.goals.values(), goalLine)].join('\n')
    if (comparison) text += '\n' + comparison
    return { kind: 'saved', transitions, text: text + question, targets, changedEntries }
  }
  if (scope.sectionId && transitions.length) return {
    kind: 'answer', text: builtin ? 'Откройте Главную.' : `Это не про «${sectionName ?? 'этот раздел'}».`,
    transitions: [{ sectionId: null, draft: message.text }],
  }
  const claimsChange = reply.kind === 'saved' || claimsWrite.test(reply.text.replaceAll('*', '').trim())
  if (state.rejectedReply) {
    if (state.rejectedReply === 'text' && !state.hadFailedWrite && reply.kind === 'answer') {
      return { kind: 'answer', text: claimsChange ? `Сейчас ничего не изменено.\n${reply.text}` : reply.text, targets }
    }
    if (!claimsChange && reply.kind === 'clarification' && reply.text.trimEnd().endsWith('?')) {
      return { kind: 'clarification', text: `Не записано. ${reply.text}` }
    }
    throw new ModelError(notSaved)
  }
  if (!claimsChange && !state.retriedRefusal && !state.writeCalls && !state.replayedWrite && !transitions.length && canRetry
    && claimsUnable.test(reply.text.replaceAll('*', ''))) {
    state.retriedRefusal = true
    return { feedback: scope.sectionId ? tryHere : tryForward }
  }
  if (!claimsChange) return { kind: reply.kind, text: reply.text, ...(transitions.length ? { transitions } : {}), ...(targets?.length && { targets }) }
  if (state.replayedWrite) return { kind: 'answer', text: 'Уже применено. Новых изменений нет.' }
  if (!canRetry) throw new ModelError(notSaved)
  state.rejectedReply = reply.kind === 'answer' && !state.hadFailedWrite ? 'text' : 'confirmation'
  return { feedback: state.rejectedReply === 'text' ? clarifyAnswer : correctWrite }
}
