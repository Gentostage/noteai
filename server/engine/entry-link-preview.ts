import { and, eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { entryHeadingPreview, readEntryHeadings } from '../../shared/entry-headings'
import type { LinkHeadings, LinkPreview } from '../../shared/planner'
import { withTransaction } from '../db'
import { entries } from '../db/schema'
import type { ToolScope } from './agent-access'
import { entryLinkTargets } from './entry-links'
import { EngineError } from './errors'
import { chatAccess, scopeViolation } from './scope'

type Target = { id: string, preview?: '1', heading?: string }

// Разрешение названий между областями не даёт прав на текст или оглавление.
export function readLinkContent(
  target: Target, { pool, scope, now = new Date() }: { pool: Pool, scope?: ToolScope, now?: Date },
): Promise<LinkHeadings | LinkPreview> {
  return withTransaction(pool, async (tx) => {
    const access = await chatAccess(tx, scope)
    const [item] = await tx.select({ title: entries.title, body: entries.body }).from(entries).where(and(
      eq(entries.id, target.id), access?.entryFilter(), entryLinkTargets(now.toISOString(), access),
    ))
    if (!item) {
      if (access?.sectionId) scopeViolation()
      throw new EngineError('NOT_FOUND', 'Цель ссылки не найдена.')
    }
    const { title, body } = item
    if (target.preview) {
      const excerpt = entryHeadingPreview(body, target.heading)
      return { title, text: excerpt.text, ...(target.heading && !excerpt.heading && { missing: true }) }
    }
    const labels = new Map<string, string>()
    for (const { label } of readEntryHeadings(body)) {
      if (title.length + 1 + label.length > 300 || /[[\]|]/.test(label)) continue
      const key = label.toLowerCase()
      if (!labels.has(key)) labels.set(key, label)
    }
    return { title, headings: [...labels.values()] }
  }, 'read')
}
