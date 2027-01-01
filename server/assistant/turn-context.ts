import { and, eq, isNull } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { ChatScope, StoredChatTarget } from '../../shared/chat'
import type { DataChange } from '../../shared/live'
import { db } from '../db'
import { sections, type ChatStep } from '../db/schema'
import { describeCatalog, listCharts, listRules } from '../engine'
import { smallDirectories } from './directories'
import { instructions, photoInstructions, turnData, type ChatArea } from './prompt'
import { chatPhotos, type PhotoHistory } from './chat-photos'
import { confirmationId, type Forwarded } from './proposals'
import { ContextLimitError, maxContextSize, ModelError, type ModelInput, type ModelProvider } from './provider'
import { compactCatalog, areaSpecs, viewPhotosSpec } from './tools'
import { trackModelRequests } from './usage'
import { previousAttempts } from './retry'
import { ruleContext } from './rule-context'
import { declinedRules, type OfferRule } from './rule-suggestions'

export type Turn = {
  pool: Pool
  provider: ModelProvider
  message: { id: string, text: string, clientId?: string | null }
  scope: ChatScope
  history: ModelInput['history']
  lastTargets?: Pick<StoredChatTarget, 'kind' | 'id' | 'label'>[]
  photoHistory?: PhotoHistory
  timeZone: string
  currency: string
  now?: Date
  originalTime?: Date
  hasPush?: () => Promise<boolean>
  forwarded?: (parts: Forwarded[]) => void
  offer?: OfferRule
  signal: AbortSignal
  requestTimeoutMs?: number
  onStep: (step: ChatStep, change?: DataChange) => Promise<void>
}

const staticSize = (area: ChatArea) => Buffer.byteLength(instructions[area]) + Buffer.byteLength(JSON.stringify(areaSpecs[area]))

// Порядок столбцов и цвета доступны по запросу describeCatalog.
function sectionCatalog(catalog: Awaited<ReturnType<typeof describeCatalog>>) {
  return {
    ...catalog,
    collections: catalog.collections.map(({ columns, ...table }) => {
      const hiddenFieldIds = columns?.filter(column => column.hidden).map(column => column.fieldId)
      return hiddenFieldIds?.length ? { ...table, hiddenFieldIds } : table
    }),
    options: catalog.options.map(({ color: _color, ...option }) => option),
  }
}

export async function prepareTurn(turn: Turn) {
  const { pool, provider, history, message, signal, timeZone, scope } = turn
  const now = turn.now ?? turn.originalTime ?? new Date()
  const context = { pool, scope }
  const [catalog, charts, visibleRules, proposalId, previous, declined, photos, hasPush] = await Promise.all([
    describeCatalog(context), listCharts(context), listRules({ ...context, onlyEnabled: true }), confirmationId(pool, scope, message),
    previousAttempts(pool, scope.chatId, message.clientId), declinedRules(pool, scope),
    chatPhotos(pool, message.id, turn.photoHistory, signal, message.text),
    turn.hasPush?.(),
  ])
  const rules = ruleContext(visibleRules)
  const builtin = [catalog.planner, catalog.notes, catalog.boards].find(section => section?.id === scope.sectionId)?.builtin ?? undefined
  const area: ChatArea = builtin ?? (scope.sectionId ? 'section' : 'home')
  const tools = turn.photoHistory?.ids.length ? [...areaSpecs[area], viewPhotosSpec] : areaSpecs[area]
  const applied = previous.map(({ groupId, schemaVersion, refs }) => ({ groupId, schemaVersion, refs }))
  const priorGroupIds = applied.map(group => group.groupId)
  // Повтор той же команды в этом ходе возвращает её первый результат, включая ID и версию записи в памяти.
  const completed = new Map<string, object>()
  for (const { clientId, ...result } of previous) completed.set(clientId.slice(clientId.lastIndexOf(':') + 1), result)
  const alreadyApplied = applied.length ? applied : undefined
  const areaData = builtin ? {
    area: builtin,
    rules, declinedRules: declined, alreadyApplied,
    ...(builtin !== 'boards' && {
      labels: await db(pool).select({ id: sections.id, name: sections.name }).from(sections)
        .where(and(isNull(sections.builtin), eq(sections.archived, false))).orderBy(sections.position),
    }),
  } : scope.sectionId ? {
    catalog: sectionCatalog(catalog), charts, rules, declinedRules: declined, alreadyApplied,
    directories: await smallDirectories(pool, catalog, timeZone, scope),
  } : {
    catalog: compactCatalog(catalog), rules, declinedRules: declined, proposalId, alreadyApplied,
    charts: charts.map(({ id, title, sectionId }) => ({ id, title, sectionId })),
  }
  const data = turnData(timeZone, now, turn.currency, scope.sectionId, {
    ...areaData, lastTargets: turn.lastTargets?.length ? turn.lastTargets : undefined,
  }, hasPush)
  // До появления usage используем верхнюю оценку по байтам UTF-8. Новый чат поможет
  // только тогда, когда данные и последнее сообщение помещаются сами по себе.
  const baseSize = staticSize(area) + Buffer.byteLength(data)
    + (photos ? Buffer.byteLength(photoInstructions[area] + JSON.stringify(viewPhotosSpec)) : 0)
  if (baseSize + Buffer.byteLength(message.text) + 16 > maxContextSize) {
    throw new ModelError('Для этого сообщения слишком велики каталог и память. Сократите их или выберите другой раздел.')
  }
  const historySize = history.reduce((size, item) => size + Buffer.byteLength(item.content) + 16, 0)
  if (baseSize + historySize > maxContextSize) throw new ContextLimitError()
  signal.throwIfAborted()
  const session = provider.start({
    instructions: instructions[area] + (photos ? photoInstructions[area] : ''), data, history, tools,
    ...(photos?.images && { photos: photos.images }),
    beginRequest: trackModelRequests(pool, message.id),
  })
  return { turn, session, proposalId, builtin, sectionName: catalog.sections[0]?.name, tools, photos, now, completed, priorGroupIds }
}
