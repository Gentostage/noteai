import type { ChangeDetail } from './chat'

export type AgentFilter = 'all' | 'writes' | 'errors' | 'slow'

export type AgentCallView = {
  id: string
  keyName: string
  tool: string
  title: string
  startedAt: string
  durationMs: number
  responseBytes: number
  outcome: 'ok' | 'error' | 'timeout' | 'aborted'
  code: string | null
  reason: string | null
  collectionName: string | null
  gap: { wanted: string, workaround: string } | null
  groupId: string | null
  undo: 'available' | 'undone' | null
}

export type AgentCallPage = { items: AgentCallView[], nextBefore: string | null }
export type AgentCallDetails = AgentCallView & { details: ChangeDetail[] }

export type AgentIssue = {
  id: string
  kind: 'error' | 'slow' | 'large' | 'gap'
  tool: string
  code: string | null
  collectionName: string | null
  title: string
  description: string
  count: number
}
export type AgentIssuePage = { items: AgentIssue[], nextOffset: number | null }
