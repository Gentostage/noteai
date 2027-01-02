import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { formatDecimal } from '../../shared/format'
import { goalStatus, goalValue } from '../../shared/goal-format'
import type { GoalView } from '../../shared/goals'
import { EngineError } from '../engine/errors'
import { readReplyValues } from '../engine/reply-values'
import { logFailure } from '../log'
import type { Entry } from './change-history'

export const maxText = 12000
export const writeReply = z.strictObject({ text: z.string() })
export const planReply = writeReply.extend({
  show: z.array(z.strictObject({ recordId: z.string(), fieldId: z.string() })).max(3).optional(),
})
export type WriteReply = z.infer<typeof planReply>

export function confirmsWrite({ kind, before, after, undone }: Entry) {
  if (undone) return false
  // У заметок и дел в ленте есть подпись даже при изменении только версии и времени правки.
  if (kind !== 'entry' || !before) return true
  const metadata = { version: 0, updatedAt: null, editedAt: null }
  return !isDeepStrictEqual({ ...before, ...metadata }, { ...after, ...metadata })
}

export async function writeReplyText(
  reply: WriteReply, result: unknown, context: Parameters<typeof readReplyValues>[1],
) {
  const text = reply.text.trim()
  if (!text || reply.text.length > maxText || text.includes('\0')) return
  if (!reply.show?.length) return text
  if (!result || typeof result !== 'object' || !('refs' in result)) return
  const refs = result.refs as Record<string, string> | undefined
  const pairs = []
  for (const pair of reply.show) {
    const recordId = pair.recordId.startsWith('$') ? refs?.[pair.recordId.slice(1)] : pair.recordId
    if (!recordId || !z.uuid().safeParse(recordId).success || !z.uuid().safeParse(pair.fieldId).success) return
    pairs.push({ recordId, fieldId: pair.fieldId })
  }
  try {
    const values = await readReplyValues(pairs, context)
    return [text, ...values].join('\n')
  }
  catch (error) {
    // Запись уже зафиксирована. При недоступном значении модель получит обычную квитанцию.
    if (!(error instanceof EngineError) || error.code === 'DATABASE') logFailure('значения для ответа чата', error)
  }
}

export function goalLine(goal: GoalView) {
  if (goal.kind === 'current') {
    if (goal.error || goal.current === null) return `${goal.name}: ${goalStatus(goal)}`
    if (goal.direction === 'atMost') return `${goal.name}: ${goalValue(goal)} → ${goalValue(goal, goal.target)} · ${goalStatus(goal)}`
  }
  return `${goal.name}: ${goalValue(goal)} из ${formatDecimal(goal.target)} · ${goalStatus(goal)}`
}
