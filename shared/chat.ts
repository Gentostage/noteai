import type { RuleSuggestion } from './rules'
import type { DataChange } from './live'
import type { FileInfo } from './files'
import type { EntryArea } from './planner'

export const replyKinds = ['saved', 'answer', 'clarification'] as const
export type PeriodReport = { heading: string, rows: { label: string, value: string }[] }[]
export type StepSummary = { ok: boolean, label: string, report?: PeriodReport }

export type ChatScope = { chatId: string, sectionId: string | null }
export type ChatTransition = { sectionId: string | null, draft: string }
export const maxChatTargets = 20
export const maxChatTargetLabel = 300
export const dataChatTargetKinds = ['entry', 'section', 'collection'] as const
export const chatTargetKinds = [...dataChatTargetKinds, 'help', 'roadmap'] as const
export type StoredChatTarget = { kind: typeof chatTargetKinds[number], id: string, label: string, open?: boolean }
export type ChatTarget = StoredChatTarget & {
  originalLabel?: string
  sectionId?: string
  area?: EntryArea
  unavailable?: boolean
}
export type ProposalPart = {
  sectionId: string
  name: string
  draft: string
  status: 'pending' | 'processing' | 'done' | 'error' | 'clarification' | 'replaced'
  text?: string
  chatId?: string
}
type TokenTotal = { tokens: number | null, unknown: boolean }
export type ChatItem = {
  id: string
  sectionId: string | null
  title: string
  updatedAt: string
  contextTokens: number | null
  newTokens: TokenTotal
  cachedTokens: TokenTotal
  totalTokens: TokenTotal
  totalCost: CostTotal
  longChat: boolean
}

export type TurnUsage = {
  cost: string | null
  input: number | null
  cached: number | null
  output: number | null
  durationMs: number | null
}
export type ChangeDetail = { label: string, value?: string }
export type PhotoPlan = {
  id: string
  status: 'pending' | 'accepted' | 'declined' | 'replaced' | 'stale'
  details: ChangeDetail[]
}
export type TurnOutcome = { label: string, details: ChangeDetail[], usage?: TurnUsage }

// cost — сумма известных цен в долларах. Отсутствие статистики у старых ходов не равно нулевой цене.
export type CostTotal = { cost: string | null, unknown: boolean }
export type JournalEntry = {
  messageId: string
  manualGroupId?: string
  agentName?: string
  sectionName: string | null
  text: string
  createdAt: string
  day: string
  outcome: TurnOutcome
}
export type JournalPage = {
  items: JournalEntry[]
  nextBefore: number | null
  days: Record<string, CostTotal>
  month: { start: string, total: CostTotal }
}

export type MessageItem = {
  id: string
  chatId: string
  photos?: FileInfo[]
  photoPlan?: PhotoPlan
  transitions?: (ChatTransition & { name: string })[]
  targets?: ChatTarget[]
  proposal?: { id: string, parts: ProposalPart[], withPhotos?: boolean }
  ruleSuggestion?: RuleSuggestion
  needsNewChat?: boolean
  position: number
  clientId: string | null
  role: 'user' | 'assistant'
  replyTo: string | null
  text: string
  status: 'processing' | 'done' | 'error'
  steps: StepSummary[]
  changes: string[]
  outcome?: TurnOutcome
  undo: 'available' | 'undone' | null
  createdAt: string
}

export type MessagePage = { items: MessageItem[], nextBefore: number | null, chat: ChatItem | null }
export type ChatEvent =
  | { type: 'text', chatId: string, messageId: string, offset: number, delta: string }
  | { type: 'step', chatId: string, messageId: string, index: number, step: StepSummary }
  | { type: 'done', chatId: string, messageId: string, status: 'done' | 'error', text: string, target?: ChatTarget, windowId?: string, clientId?: string }
  | { type: 'data_changed', chatId?: string, messageId?: string, clientId?: string, windowId?: string, change: DataChange }
  | { type: 'accepted', chatId: string, messageId: string }
