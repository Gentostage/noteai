import { getQuery, type H3Event } from 'h3'
import { z } from 'zod'
import type { AgentCallDetails } from '../../shared/agent-calls'
import { agentChangeDetails } from '../assistant/feed'
import { EngineError, parse } from '../engine/errors'
import { agentCallPage } from '../mcp/call-page'
import { readIssues } from '../mcp/issues'
import type { ApiContext } from './api'

const page = z.strictObject({
  filter: z.enum(['all', 'writes', 'errors', 'slow']).default('all'),
  before: z.uuid().optional(),
  issue: z.string().regex(/^[0-9a-f]{32}$/).optional(),
})
const detail = z.strictObject({ id: z.uuid() })
const issues = z.strictObject({ offset: z.coerce.number().int().nonnegative().optional() })

export function agentRoutes({ pool, timeZone }: ApiContext) {
  return {
    calls(event: H3Event) {
      return agentCallPage(pool, parse(page, getQuery(event)))
    },
    async detail(event: H3Event): Promise<AgentCallDetails> {
      const { id } = parse(detail, getQuery(event))
      const { items: [call] } = await agentCallPage(pool, { id })
      if (!call) throw new EngineError('NOT_FOUND', 'Обращение не найдено.')
      const details = call.groupId ? await agentChangeDetails(pool, call.groupId, timeZone) : []
      return { ...call, details }
    },
    issues(event: H3Event) {
      return readIssues(pool, parse(issues, getQuery(event)).offset)
    },
  }
}
