import { and, asc, eq, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { Pool, PoolClient } from 'pg'
import type { z } from 'zod'
import { filesFor } from '../files/storage'
import { db } from '../db'
import { beginRequest } from '../db/maintenance'
import { logFailure } from '../log'
import { chats, messageFiles, messages, photoPlans, proposalDeliveries, ruleSuggestions, sections, type ChatStep } from '../db/schema'
import { EngineError, parse } from '../engine/errors'
import { ContextLimitError, ModelError, type ModelProvider } from './provider'
import type { ChatEvent, ChatScope } from '../../shared/chat'
import type { DataChange } from '../../shared/live'
import type { RuleSuggestion } from '../../shared/rules'
import { changesByMessage, messagePage, summarizeStep } from './feed'
import type { EntryDetail, EntryPage } from '../../shared/planner'
import { insertTurn, sendMessageSchema } from './threads'
import { confirmSchema, dispatchProposal, isDestination, type Forwarded } from './proposals'
import { failedAction, runTurn, type TurnReply } from './turn'
import { targetsForHistory, targetsForReply } from './chat-targets'
import { interruptModelRequests } from './usage'
import { decidePhotoPlan, postPhotoPlan } from './photo-plans'

export type { ChatEvent } from '../../shared/chat'

type ChatMessage = typeof messages.$inferSelect
type Settings = {
  pool: Pool, provider: ModelProvider, timeZone: string, currency?: string, timeoutMs?: number, requestTimeoutMs?: number, now?: Date,
  hasPush?: () => Promise<boolean>
  runTurnSlot?: (action: () => Promise<void>, signal: AbortSignal) => Promise<void>
}
const pending = and(eq(messages.role, 'user'), eq(messages.status, 'processing'))

export function createChat({
  pool, provider, timeZone, currency = 'RUB', timeoutMs = 300_000, requestTimeoutMs, now, hasPush, runTurnSlot = action => action(),
}: Settings) {
  const database = db(pool)
  const listeners = new Set<(event: ChatEvent) => void>()
  const turnWindows = new Map<string, string>()
  const shutdown = new AbortController()
  let paused = false
  let draining = 0
  let owner: PoolClient | undefined
  let startup: Promise<void> | undefined
  let queue = Promise.resolve()
  let submissions = Promise.resolve()

  function emit(event: ChatEvent) {
    for (const listener of listeners) {
      try { listener(event) }
      catch { listeners.delete(listener) }
    }
  }

  async function finish(messageId: string, status: 'done' | 'error', text: string,
    result?: TurnReply & { scope: ChatScope, suggestion?: RuleSuggestion }, completedAt: Date | null = new Date(), needsNewChat = false) {
    if (status === 'error') {
      const applied = (await changesByMessage(pool, [messageId], timeZone)).get(messageId)?.changes ?? []
      if (applied.length) text += `\nУже применено:\n${applied.join('\n')}`
      else if (text === failedAction) text = 'Не удалось записать, ничего не изменено.'
    }
    const { chatId, target, clientId } = await database.transaction(async (tx) => {
      const [entry] = await tx.update(messages).set({ status, completedAt }).where(eq(messages.id, messageId))
        .returning({ id: messages.id, chatId: messages.chatId, position: messages.position, clientId: messages.clientId })
      if (result?.transitions?.some(isDestination) || result?.photoPlan) {
        // dispatchProposal берёт ту же блокировку до проверки более свежих предложений.
        await tx.select({ id: chats.id }).from(chats).where(eq(chats.id, entry!.chatId)).for('update')
      }
      const navigation = result && await targetsForReply(tx, result.scope, result.targets, result.changedEntries ?? [], now ?? new Date())
      const [reply] = await tx.update(messages).set({
        status, completedAt, text, resultKind: result?.kind ?? null, needsNewChat,
        transitions: result?.transitions ?? [], targets: navigation?.stored ?? [],
      }).where(eq(messages.replyTo, messageId)).returning({ id: messages.id })
      if (result?.suggestion) await tx.insert(ruleSuggestions).values({ ...result.suggestion, messageId: reply!.id })
      if (result?.photoPlan) await postPhotoPlan(tx, entry!, result.photoPlan)
      // При уточнении на Главной снимки находятся в прежней реплике.
      // Закрепляем их за предложением, не меняя текст и вложения пользователя.
      if (result?.forwardPhotosFrom && result.forwardPhotosFrom !== messageId) {
        await tx.execute(sql`insert into ${messageFiles} (message_id, file_id, position)
          select ${reply!.id}, file_id, position from ${messageFiles} where message_id = ${result.forwardPhotosFrom}`)
      }
      return { chatId: entry!.chatId, clientId: entry!.clientId, target: navigation?.target }
    })
    // В SSE и при переподключении доступен только подтверждённый итог.
    const windowId = turnWindows.get(messageId)
    if (status === 'done') emit({ type: 'text', chatId, messageId, delta: text, offset: 0 })
    emit({ type: 'done', chatId, messageId, status, text, ...(target && windowId && clientId && { target, windowId, clientId }) })
  }

  function notifyForwarded(chatId: string, parts: Forwarded[]) {
    for (const part of parts) emit({ type: 'accepted', ...part })
    emit({ type: 'data_changed', chatId, change: { targets: ['chats'] } })
  }

  async function processTurn(message: ChatMessage, originalTime: Date | null) {
    const { id: messageId, chatId } = message
    const windowId = turnWindows.get(messageId)
    const [reply] = await database.select({
      id: messages.id, sectionId: chats.sectionId, archived: sections.archived,
    }).from(messages)
      .innerJoin(chats, eq(chats.id, messages.chatId))
      .leftJoin(sections, eq(sections.id, chats.sectionId))
      .where(and(eq(messages.replyTo, messageId), eq(messages.chatId, chatId)))
    if (!reply) throw new Error('В ленте отсутствует ответ для сообщения.')
    if (reply.archived) return finish(messageId, 'error', 'Раздел перенесён в архив до начала обработки сообщения.')
    const scope = { chatId, sectionId: reply.sectionId }
    const previous = await database.select({
      id: messages.id, role: messages.role, content: messages.text, transitions: messages.transitions, kind: messages.resultKind,
      targets: messages.targets, status: messages.status,
      count: sql<number>`(select count(*)::int from ${messageFiles} where message_id = ${messages.id})`,
      plan: { status: photoPlans.status, details: photoPlans.details, sourceId: photoPlans.sourceId },
    }).from(messages).leftJoin(photoPlans, eq(photoPlans.messageId, messages.replyTo))
      .where(and(eq(messages.chatId, chatId), lt(messages.position, message.position), ne(messages.status, 'processing')))
      .orderBy(asc(messages.position))
    // Уточнения сохраняют требование согласия, но повторно отправлять снимки не нужно.
    let correction: string | undefined
    const history = previous.map(({ id, role, content, transitions, count, plan, kind }) => {
      if (transitions.length && !content) content = 'Предложение отправки: ' + JSON.stringify(transitions)
      if (role === 'user' && count) {
        correction = id
        content += `\n[Фото: ${count}, messageId: ${id}]`
      }
      if (role === 'assistant' && kind !== 'clarification') correction = plan?.status === 'replaced' ? plan.sourceId : undefined
      if (plan) content += `\n[Карточка: ${plan.status}] ` + JSON.stringify(plan.details)
      return { role, content }
    })
    const photoHistory = {
      ids: previous.filter(row => row.role === 'user' && row.count).map(row => row.id),
      correction,
    }
    history.push({ role: message.role, content: message.text })
    const steps: ChatStep[] = []
    let suggestion: RuleSuggestion | undefined
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(timeoutMs)])
    try {
      const last = previous.findLast(row => row.role === 'assistant')
      const lastTargets = last?.status === 'done'
        ? (await targetsForHistory(pool, scope, [last], now)).get(last.id)?.flatMap(({ kind, id, label, unavailable }) =>
            unavailable || kind === 'help' || kind === 'roadmap' ? [] : [{ kind, id, label }])
        : undefined
      const result = await runTurn({
        pool, provider, message, history, lastTargets, photoHistory, timeZone, currency, signal, requestTimeoutMs, scope,
        now, originalTime: originalTime ?? undefined, hasPush,
        forwarded: parts => notifyForwarded(chatId, parts),
        offer(candidate) {
          if (suggestion) return false
          suggestion = candidate
          return true
        },
        async onStep(step, change) {
          try {
            const summary = await summarizeStep(pool, messageId, step, timeZone)
            // При очистке быстрой заметки её текст не должен остаться в протоколах чтения.
            let result = step.name === 'readHelp' ? undefined : step.result
            if (step.ok && step.name === 'findEntries') {
              result = { items: (result as EntryPage).items.map(({ id }) => ({ id })) }
            }
            if (step.ok && step.name === 'readEntry') {
              const { entry, children } = result as EntryDetail
              result = { entry: { id: entry.id }, children: children.map(({ id }) => ({ id })) }
            }
            steps.push({ ...step, result, ...summary })
            await database.update(messages).set({ steps }).where(eq(messages.id, reply.id))
            emit({ type: 'step', chatId, messageId, step: summary, index: steps.length - 1 })
          }
          finally {
            // Изменение уже зафиксировано, даже если не удалось описать шаг.
            if (change) emit({
              type: 'data_changed', chatId, messageId, change,
              ...(windowId && { windowId, clientId: message.clientId ?? undefined }),
            })
          }
        },
      })
      signal.throwIfAborted()
      await finish(messageId, 'done', result.text, { ...result, scope, suggestion })
    }
    catch (error) {
      // При остановке следующий процесс восстановит состояние из зафиксированных групп.
      if (shutdown.signal.aborted) return
      if (!signal.aborted && !(error instanceof ModelError)) logFailure('ход чата', error)
      const reason = signal.aborted ? 'Истекло время обработки сообщения.'
        : error instanceof ModelError ? error.message : 'Не удалось обработать сообщение.'
      await finish(messageId, 'error', reason, undefined, new Date(), error instanceof ContextLimitError)
    }
  }

  async function drain() {
    const proposal = alias(messages, 'proposal')
    const original = alias(messages, 'original')
    while (!paused && !shutdown.signal.aborted) {
      const [next] = await database.select({
        message: messages, originalTime: original.createdAt, homeChatId: original.chatId,
      }).from(messages)
        .leftJoin(proposalDeliveries, eq(proposalDeliveries.messageId, messages.id))
        .leftJoin(proposal, eq(proposal.id, proposalDeliveries.proposalId))
        .leftJoin(original, eq(original.id, proposal.replyTo))
        .where(and(pending, isNull(messages.startedAt)))
        .orderBy(asc(messages.position)).limit(1)
      if (!next || paused || shutdown.signal.aborted) return
      // Ждём общую очередь до startedAt. Незахваченные ходы можно продолжить после SIGTERM.
      await runTurnSlot(async () => {
        if (paused || shutdown.signal.aborted) return
        await database.update(messages).set({ startedAt: new Date() }).where(eq(messages.id, next.message.id))
        try { await processTurn(next.message, next.originalTime) }
        finally { turnWindows.delete(next.message.id) }
        if (next.homeChatId) emit({ type: 'data_changed', chatId: next.homeChatId, change: { targets: ['chats'] } })
      }, shutdown.signal)
    }
  }

  function schedule() {
    draining++
    queue = queue.then(drain, drain).finally(() => { draining-- })
    // Ошибки модели уже записаны в ленту. Здесь возможна недоступность самой БД.
    void queue.catch(error => logFailure('очередь сообщений', error))
  }

  async function initialize() {
    shutdown.signal.throwIfAborted()
    const connection = await pool.connect()
    let connectionError: Error | undefined
    connection.on('error', (error) => {
      connectionError = error
      if (owner === connection) shutdown.abort()
    })
    function checkStartup() {
      if (connectionError) throw connectionError
      shutdown.signal.throwIfAborted()
    }

    try {
      checkStartup()
      // Только владелец очереди может считать незаконченные ходы прерванными.
      const { rows } = await connection.query("select pg_try_advisory_lock(hashtext('noteai.chat')) as acquired")
      if (!rows[0].acquired) throw new Error('Очередь сообщений уже обслуживается другим процессом.')
      checkStartup()
      await interruptModelRequests(pool)
      checkStartup()
      const interrupted = await database.select({ id: messages.id }).from(messages)
        .where(and(pending, isNotNull(messages.startedAt)))
      for (const { id } of interrupted) {
        checkStartup()
        // Момент остановки неизвестен. Простой сервера не должен попадать в длительность хода.
        await finish(id, 'error', 'Сервер перезапущен во время обработки. Сообщение не отправлялось повторно.', undefined, null)
      }
      checkStartup()
      owner = connection
      schedule()
    }
    catch (error) {
      connection.release(true)
      throw error
    }
  }

  function start() {
    return startup ??= initialize().catch((error) => {
      startup = undefined
      throw error
    })
  }

  async function submit(input: z.infer<typeof sendMessageSchema>, windowId?: string) {
    await start()
    if (paused || shutdown.signal.aborted) throw new EngineError('BUSY', 'Очередь сообщений временно недоступна.')
    const { message, inserted } = await database.transaction(tx => insertTurn(tx, input, filesFor(pool)))
    if (inserted) {
      if (windowId) turnWindows.set(message.id, windowId)
      emit({ type: 'accepted', chatId: message.chatId, messageId: message.id })
      schedule()
    }
    return message
  }

  function enqueue<T>(callback: () => Promise<T>) {
    const release = beginRequest(pool)
    const receipt = submissions.then(callback).finally(release)
    submissions = receipt.then(() => {}, () => {})
    return receipt
  }

  async function idle() {
    await submissions
    await queue
  }

  return {
    start,
    isReady: () => owner !== undefined && !paused && !shutdown.signal.aborted,
    busy: () => draining > 0,
    pause: () => { paused = true },
    stop: () => shutdown.abort(),
    idle,
    async send(input: unknown, windowId?: string) {
      const parsed = parse(sendMessageSchema, input)
      return enqueue(() => submit(parsed, windowId))
    },
    async confirm(input: unknown) {
      const { proposalId } = parse(confirmSchema, input)
      return enqueue(async () => {
        await start()
        if (paused || shutdown.signal.aborted) throw new EngineError('BUSY', 'Очередь сообщений временно недоступна.')
        const { chatId, forwarded } = await dispatchProposal(pool, proposalId)
        notifyForwarded(chatId, forwarded)
        if (forwarded.length) schedule()
        return { ok: true }
      })
    },
    decidePhoto(input: unknown, windowId?: string) {
      return decidePhotoPlan(pool, timeZone, input, (change, turn) => emit({ type: 'data_changed', change, windowId, ...turn }))
    },
    list(input: unknown = {}) {
      return messagePage(pool, input, timeZone)
    },
    subscribe(listener: (event: ChatEvent) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    notifyChange(change: DataChange, windowId?: string) {
      emit({ type: 'data_changed', change, windowId })
    },
    async close() {
      shutdown.abort()
      listeners.clear()
      try {
        await startup?.catch(() => {})
        await idle()
      }
      finally {
        const connection = owner
        owner = undefined
        if (connection) {
          // release(true) закрывает соединение асинхронно. Следующий владелец может стартовать сразу после close().
          try { await connection.query("select pg_advisory_unlock(hashtext('noteai.chat'))") }
          finally { connection.release(true) }
        }
      }
    },
  }
}

export type Chat = ReturnType<typeof createChat>
