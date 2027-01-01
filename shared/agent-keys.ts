export type AgentAccess = 'read' | 'write'

export type AgentKey = {
  id: string
  name: string
  access: AgentAccess
  suffix: string
  createdAt: string
  lastUsedAt: string | null
}
