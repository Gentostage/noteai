import { AssertionError } from 'node:assert'
import { asc, eq } from 'drizzle-orm'
import { createChat } from '../../server/assistant/chat'
import type { ModelProvider } from '../../server/assistant/provider'
import { db } from '../../server/db'
import { changeGroups, chats, journal, messages, proposalDeliveries } from '../../server/db/schema'
import { EngineError } from '../../server/engine'
import { withTemporaryDatabase } from '../../tests/temp-db'
import {
  DialogueInvariantError, evalTimeZone, type ChatTarget, type DialogueScenario, type DialogueTurn,
} from './dialogues'
import type { EvaluationScenario } from './scenarios'
import { readRequests, type RequestUsage } from './usage'

type CheckCode = 'ABORTED' | 'TIMEOUT' | 'TURN_FAILED' | 'READ_ONLY_WRITE' | 'STEP_SEQUENCE' | 'JOURNAL_MISMATCH'
  | 'CHAT_MISMATCH'
const transcriptTools = new Set(['describeCatalog', 'runQuery', 'upcoming', 'periodSummary', 'applyPlan', 'undo', 'listCharts', 'saveChart', 'readRecipe',
  'removeChart', 'calculate', 'searchNotes', 'readNote', 'saveNote', 'suggestRule', 'readHelp',
  'confirmProposal', 'describeWidgets', 'changeWidgets', 'findEntries', 'readEntry', 'changeEntries'])

class EvaluationError extends Error {
  constructor(readonly code: CheckCode, message: string) {
    super(message)
  }
}

type StepResult = 'passed' | 'failed' | 'not-run'
type FailureCode = CheckCode | EngineError['code'] | 'ASSERTION' | 'EVAL_ERROR'
type TranscriptTurn = {
  name: string
  user: string
  reply?: string
  status: StepResult
  code?: FailureCode
  timeMs?: number
  modelSteps?: number
  checks: string[]
}
export type EvaluationTranscript = { dialogue: DialogueScenario['dialogue'], turns: TranscriptTurn[] }
type EvaluationCase = EvaluationScenario | DialogueScenario
type EvaluationResult = {
  name: string
  steps: StepResult[]
  transcript?: EvaluationTranscript
  suite?: DialogueScenario['suite']
  usage?: RequestUsage[][]
} & (
  | { passed: true }
  | { passed: false, reason: string, code: FailureCode }
)

function assertActive(deadline: number, signal?: AbortSignal) {
  if (signal?.aborted) throw new EvaluationError('ABORTED', 'Запуск прерван')
  if (performance.now() >= deadline) throw new EvaluationError('TIMEOUT', 'Истёк лимит времени сценария')
}

function failureDetails(error: unknown): { code: FailureCode, reason: string } {
  if (error instanceof EvaluationError) {
    return { code: error.code, reason: error.message }
  }
  if (error instanceof AssertionError || error instanceof DialogueInvariantError) {
    return { code: 'ASSERTION', reason: error.message }
  }
  if (error instanceof EngineError) {
    return { code: error.code, reason: `Движок вернул ${error.code}` }
  }
  return { code: 'EVAL_ERROR', reason: 'Не удалось подготовить временную базу или выполнить сценарий' }
}

async function evaluate(
  scenario: EvaluationCase,
  provider: ModelProvider,
  deadline: number,
  turnTimeoutMs: number,
  requestTimeoutMs?: number,
  signal?: AbortSignal,
): Promise<EvaluationResult> {
  const phraseCount = 'dialogue' in scenario ? scenario.phrases.length : scenario.phraseCount
  const steps: StepResult[] = Array.from({ length: phraseCount }, () => 'not-run')
  const transcript: EvaluationTranscript | undefined = 'dialogue' in scenario ? {
    dialogue: scenario.dialogue,
    turns: scenario.phrases.map((user, index) => ({
      user, name: scenario.stepNames[index] ?? 'Проверка', status: 'not-run', checks: [],
    })),
  } : undefined
  const result: Pick<EvaluationResult, 'name' | 'steps' | 'transcript' | 'suite' | 'usage'> = {
    name: scenario.name, steps, ...(transcript ? { transcript } : {}),
    ...('suite' in scenario ? { suite: scenario.suite } : {}),
  }
  try {
    assertActive(deadline, signal)
    await withTemporaryDatabase(async (pool) => {
      assertActive(deadline, signal)
      if ('dialogue' in scenario && scenario.setup) {
        await scenario.setup(pool)
        assertActive(deadline, signal)
      }
      const remainingMs = Math.max(1, Math.ceil(deadline - performance.now()))
      const observed: { steps: number, input?: DialogueTurn['input'] } = { steps: 0 }
      const measured: ModelProvider = {
        start(input) {
          const { instructions, history, data } = input
          observed.input ??= { instructions, history, data }
          const session = provider.start(input)
          return {
            step(request) {
              observed.steps++
              return session.step(request)
            },
          }
        },
      }
      const chat = createChat({ pool, provider: measured, timeZone: evalTimeZone, timeoutMs: Math.min(turnTimeoutMs, remainingMs),
        requestTimeoutMs,
        now: 'dialogue' in scenario ? scenario.now : undefined })
      let closing: Promise<void> | undefined
      const close = () => closing ??= chat.close()
      const cancel = () => { void close().catch(() => {}) }
      const timer = setTimeout(cancel, remainingMs)
      signal?.addEventListener('abort', cancel, { once: true })
      const currentChats = new Map<string | null, string>()
      const observedDeliveries = new Set<string>()

      async function receive(text: string, turn: number, target: ChatTarget = { sectionId: null }) {
        assertActive(deadline, signal)
        observed.steps = 0
        observed.input = undefined
        const startedAt = performance.now()
        const { sectionId } = target
        const chatId = target.chatId === undefined ? currentChats.get(sectionId) ?? null : target.chatId
        const receipt = await chat.send({ clientId: `eval-${turn}`, text, sectionId, chatId })
        const entry = transcript?.turns[turn - 1]
        try {
          await chat.idle()
        } finally {
          if (entry) {
            entry.timeMs = performance.now() - startedAt
            entry.modelSteps = observed.steps
          }
          const deliveries = await db(pool).select({ id: messages.id }).from(proposalDeliveries)
            .innerJoin(messages, eq(messages.id, proposalDeliveries.messageId)).orderBy(asc(messages.position))
          const forwarded = deliveries.filter(({ id }) => !observedDeliveries.has(id))
          for (const { id } of forwarded) observedDeliveries.add(id)
          if (forwarded.length) entry?.checks.push(`Пересланных сообщений в этом ходе ${forwarded.length}.`)
          const requests = (await Promise.all([
            readRequests(pool, receipt.id), ...forwarded.map(({ id }) => readRequests(pool, id)),
          ])).flat()
          if (requests.length) {
            result.usage ??= []
            result.usage[turn - 1] = requests
          }
        }
        assertActive(deadline, signal)
        const [reply] = await db(pool).select().from(messages).where(eq(messages.replyTo, receipt.id))
        const [conversation] = await db(pool).select({ sectionId: chats.sectionId })
          .from(chats).where(eq(chats.id, receipt.chatId))
        if (conversation?.sectionId !== sectionId || (chatId !== null && receipt.chatId !== chatId)
          || (chatId === null && receipt.chatId === currentChats.get(sectionId))
          || (reply && reply.chatId !== receipt.chatId)) {
          throw new EvaluationError('CHAT_MISMATCH', `Ход ${turn} оказался в другом чате или разделе`)
        }
        currentChats.set(sectionId, receipt.chatId)
        if (reply?.status === 'done') {
          const [change] = await db(pool).select({ id: journal.groupId }).from(changeGroups)
            .innerJoin(journal, eq(journal.groupId, changeGroups.id))
            .where(eq(changeGroups.messageId, receipt.id)).limit(1)
          entry?.checks.push(`Итог ${reply.resultKind}. В журнале этого сообщения ${change ? 'есть изменения' : 'нет изменений'}.`)
          if (!reply.resultKind || (reply.resultKind === 'saved') !== Boolean(change)) {
            throw new EvaluationError('JOURNAL_MISMATCH', `Итог хода ${turn} противоречит журналу`)
          }
        }
        return { receipt, reply, input: observed.input }
      }

      async function checkReadOnly(messageId: string, turn: number) {
        const [change] = await db(pool).select({ id: changeGroups.id }).from(changeGroups)
          .where(eq(changeGroups.messageId, messageId)).limit(1)
        if (change) {
          throw new EvaluationError('READ_ONLY_WRITE', `Аналитический ход ${turn} записал изменения в БД`)
        }
      }

      try {
        await chat.start()
        assertActive(deadline, signal)
        if ('dialogue' in scenario) {
          const history: DialogueTurn[] = []
          for (const [index, entry] of transcript!.turns.entries()) {
            assertActive(deadline, signal)
            const startedAt = performance.now()
            steps[index] = entry.status = 'failed'
            try {
              const target = await scenario.chatTarget?.(pool, index)
              if (index && scenario.followUp) entry.user = await scenario.followUp(pool, index) ?? entry.user
              const { receipt, reply, input } = await receive(entry.user, index + 1, target)
              history[index] = { messageId: receipt.id, sentAt: receipt.createdAt, modelSteps: observed.steps, steps: reply?.steps ?? [], reply, input }
              entry.reply = reply?.text
              const called = reply?.steps.filter(step => transcriptTools.has(step.name))
                .map(step => `${step.name}=${step.ok ? 'ok' : 'error'}`)
              if (called?.length) entry.checks.push(`Инструменты ${called.join(', ')}.`)
              if (reply?.status !== 'done') {
                throw new EvaluationError('TURN_FAILED', `Ход ${index + 1} не завершён успешно`)
              }
              if (scenario.readOnly.includes(index)) await checkReadOnly(receipt.id, index + 1)
              await scenario.verify(pool, index, history, summary => entry.checks.push(summary))
              steps[index] = entry.status = 'passed'
            } catch (error) {
              if (error instanceof DialogueInvariantError) entry.checks.push(`Нарушение. ${error.message}`)
              entry.code = signal?.aborted ? 'ABORTED'
                : performance.now() >= deadline ? 'TIMEOUT'
                : failureDetails(error).code
              if (scenario.stopOnFailure) break
            } finally {
              entry.timeMs ??= performance.now() - startedAt
            }
          }
          assertActive(deadline, signal)
          return
        }
        let turn = 0
        await scenario.run(pool, async (text, options) => {
          assertActive(deadline, signal)
          if (turn >= steps.length || (turn > 0 && steps[turn - 1] !== 'passed')) {
            throw new EvaluationError('STEP_SEQUENCE', 'Нарушена последовательность проверок')
          }
          steps[turn++] = 'failed'
          const { receipt, reply } = await receive(text, turn, { sectionId: options?.sectionId ?? null })
          if (reply?.status !== 'done') {
            throw new EvaluationError('TURN_FAILED', `Ход ${turn} не завершён успешно`)
          }
          if (options?.readOnly) {
            await checkReadOnly(receipt.id, turn)
          }
          return reply.steps
        }, () => {
          assertActive(deadline, signal)
          if (steps[turn - 1] !== 'failed') {
            throw new EvaluationError('STEP_SEQUENCE', 'Шаг проверки не начат или уже проверен')
          }
          steps[turn - 1] = 'passed'
        })
        if (steps.some(step => step !== 'passed')) {
          throw new EvaluationError('STEP_SEQUENCE', 'Сценарий не проверил все фразы')
        }
        assertActive(deadline, signal)
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        await close()
      }
    })
    const failed = transcript?.turns.find(entry => entry.status === 'failed')
    if (failed) {
      return { ...result, passed: false, code: failed.code ?? 'EVAL_ERROR', reason: 'Не прошла проверка хода диалога' }
    }
    return { ...result, passed: true }
  } catch (error) {
    if (signal?.aborted) {
      return { ...result, passed: false, code: 'ABORTED', reason: 'Запуск прерван' }
    }
    if (performance.now() >= deadline) {
      return { ...result, passed: false, code: 'TIMEOUT', reason: 'Истёк лимит времени сценария' }
    }
    return { ...result, passed: false, ...failureDetails(error) }
  }
}

export async function runEvaluation({
  provider,
  scenarios: selected,
  timeoutMs = 300_000,
  turnTimeoutMs = 300_000,
  requestTimeoutMs,
  signal,
}: {
  provider: ModelProvider
  scenarios: readonly EvaluationCase[]
  timeoutMs?: number
  turnTimeoutMs?: number
  requestTimeoutMs?: number
  signal?: AbortSignal
}) {
  if (!selected?.length) throw new Error('Для eval нужен явный список сценариев.')
  const deadline = performance.now() + timeoutMs
  // Выполняем последовательно. После отказа провайдера следующие фразы не отправляем.
  const results: EvaluationResult[] = []
  for (const scenario of selected) {
    results.push(await evaluate(scenario, provider, deadline, turnTimeoutMs, requestTimeoutMs, signal))
  }
  return results
}
