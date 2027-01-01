import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { AgentIssue, AgentIssuePage } from '../../shared/agent-calls'
import { withTransaction } from '../db'
import { agentCalls, collections } from '../db/schema'
import { agentCallCutoff, type AgentCallGap } from './calls'

const titles: Record<string, string> = {
  describeCatalog: 'Список таблиц', runQuery: 'Запрос к таблице', applyPlan: 'Запись в таблицы',
  readHelp: 'Чтение справки', readRecipe: 'Справка о командах', calculate: 'Расчёт',
  upcoming: 'Ближайшие сроки', periodSummary: 'Итоги периода',
  describeWidgets: 'Чтение обзора', changeWidgets: 'Настройка обзора',
  findEntries: 'Поиск записей', readEntry: 'Чтение записи', readBoard: 'Чтение доски',
  changeEntries: 'Правка заметок, дел и досок',
  searchNotes: 'Поиск в памяти', readNote: 'Чтение памяти', saveNote: 'Правка памяти',
  listCharts: 'Список графиков', saveChart: 'Сохранение графика', removeChart: 'Удаление графика',
  undo: 'Отмена правки', readIssues: 'Чтение узких мест', reportGap: 'Не хватило команды',
}

export function toolTitle(tool: string) {
  return titles[tool] ?? 'Неизвестная команда'
}

// Один вызов может одновременно попасть в несколько групп. Отбор использует
// те же условия и ключ группы, что список на экране и в readIssues.
export const issueRows = sql`
  select c.id as call_id, c.tool, c.collection_id, c.started_at, c.duration_ms, c.response_bytes,
    i.kind, i.code, i.gap, case when i.kind = 'error' then c.reason end as reason,
    md5(jsonb_build_array(i.kind, c.tool, c.collection_id, i.code,
      case when i.code = 'VALIDATION' then to_jsonb(c.reason) else i.gap end)::text) as issue_id
  from ${agentCalls} c
  cross join lateral (values
    ('error', c.outcome <> 'ok', c.code, null::jsonb),
    ('slow', c.duration_ms > 1000, null, null),
    ('large', c.response_bytes > 32768, null, null),
    ('gap', c.gap is not null, null, c.gap)
  ) i(kind, matches, code, gap)
  where c.started_at >= ${agentCallCutoff} and i.matches`

type IssueRow = Omit<AgentIssue, 'title' | 'description'> & {
  reason: string | null, gap: AgentCallGap | null, durationMs: number, responseBytes: number,
}

function describeIssue(row: IssueRow): AgentIssue {
  const { id, kind, tool, count, collectionName, code, gap } = row
  const base = { id, kind, tool, count, collectionName, code }
  const action = [toolTitle(tool), collectionName && `«${collectionName}»`].filter(Boolean).join(' · ')
  if (gap) return { ...base, title: `Нет команды: ${gap.wanted}`, description: gap.workaround }
  if (kind === 'error') {
    const title = code === 'CONFLICT' ? 'Конфликт правок' : row.reason ?? 'Ошибка команды'
    return { ...base, title, description: [action, code].filter(Boolean).join(' · ') }
  }
  if (kind === 'slow') {
    const seconds = (Math.ceil(row.durationMs / 100) / 10).toLocaleString('ru-RU')
    return { ...base, title: 'Медленный вызов', description: `${action} · до ${seconds} с` }
  }
  return { ...base, title: 'Большой ответ', description: `${action} · до ${Math.ceil(row.responseBytes / 1024)} КБ` }
}

export function readIssues(pool: Pool, offset = 0): Promise<AgentIssuePage> {
  const limit = 30
  return withTransaction(pool, async tx => {
    const { rows } = await tx.execute<IssueRow>(sql`
      with issues as (${issueRows}), ranked as (
        select issue_id as id, kind, tool, code, collection_id, gap, count(*)::int as count,
          max(reason) as reason, max(duration_ms) as "durationMs", max(response_bytes) as "responseBytes",
          max(started_at) as latest
        from issues group by issue_id, kind, tool, code, collection_id, gap
        order by count desc, latest desc, issue_id limit ${limit + 1} offset ${offset}
      )
      select r.*, t.name as "collectionName" from ranked r left join ${collections} t on r.collection_id = t.id
      order by r.count desc, r.latest desc, r.id`)
    return { items: rows.slice(0, limit).map(describeIssue), nextOffset: rows.length > limit ? offset + limit : null }
  }, 'read')
}
