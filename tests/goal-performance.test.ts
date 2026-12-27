import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { Client, type Pool, type QueryConfig } from 'pg'
import { expect, it, vi } from 'vitest'
import { db } from '../server/db'
import { applyPlan, readHome } from '../server/engine'
import { column, table } from '../server/engine/names'
import type { Command } from '../shared/commands'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const now = new Date('2032-05-20T21:15:00Z')
const timeZone = 'Europe/Moscow'
const context = () => ({ pool, now, timeZone, source: 'Тест чтения Главной', clientId: randomUUID() })

async function seedSection(sectionIndex: number) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: `Раздел ${sectionIndex + 1}`, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Пробные записи', ref: 'entries' },
    { op: 'addField', collectionId: '$entries', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$entries', name: 'Группа', type: 'integer', ref: 'segment' },
    { op: 'addField', collectionId: '$entries', name: 'Величина', type: 'decimal', aggregates: ['sum'], ref: 'amount' },
    { op: 'setEvent', collectionId: '$entries', event: { dateFieldId: '$date', valueFieldId: '$amount' } },
  ], context())
  const { entries: collectionId, section: sectionId, date: dateId, segment: segmentId, amount: amountId } = refs

  // В каждой группе по 200 строк. Первые 20 лежат в прошлом месяце,
  // следующие 100–144 уже наступили, остальные приходятся на завтрашнюю дату.
  await db(pool).execute(sql`
    insert into ${table(collectionId!)} (${column(dateId!)}, ${column(segmentId!)}, ${column(amountId!)})
    select case
      when n / 5 < 20 then date '2032-04-30'
      when n / 5 < 120 + 10 * (n % 5) + ${sectionIndex} then date '2032-05-21'
      else date '2032-05-22'
    end, n % 5, ${sectionIndex + 1}::numeric + (n % 5) * 0.125
    from generate_series(0, 999) as seed(n)
  `)

  const specs = Array.from({ length: 5 }, (_, segment) => (['count', 'sum'] as const).map((aggregate) => {
    const count = 100 + 10 * segment + sectionIndex
    const current = String(aggregate === 'count' ? count : count * (sectionIndex + 1 + segment / 8))
    const command = {
      op: 'createGoal', name: `${aggregate === 'count' ? 'Количество' : 'Сумма'} группы ${segment + 1}`,
      ref: `${aggregate}${segment}`, period: 'month', direction: 'atLeast', target: current,
      query: {
        collectionId: collectionId!, aggregate, ...(aggregate === 'sum' && { fieldId: amountId! }),
        filters: [{ field: { fieldId: segmentId! }, op: 'eq', value: segment }],
      },
    } satisfies Extract<Command, { op: 'createGoal' }>
    return { command, current }
  })).flat()
  const { refs: goalIds } = await applyPlan(specs.map(({ command }) => command), context())
  return {
    sectionId,
    relationName: `t_${collectionId!.replaceAll('-', '')}`,
    expected: specs.map(({ command, current }) => ({
      id: goalIds[command.ref], sectionId, collectionId, name: command.name,
      aggregate: command.query.aggregate, current, target: current, met: true,
    })),
  }
}

async function readMeasuredHome(pool: Pool) {
  const driver = vi.spyOn(Client.prototype, 'query')
  try {
    const start = performance.now()
    const page = await readHome({ pool, timeZone, now })
    const elapsed = performance.now() - start
    console.info(`Главная с 5000 строками и 50 целями, мс ${elapsed.toFixed(1)}`)
    const statements = driver.mock.calls.map(([statement, params]: [string | QueryConfig<unknown[]>, ...unknown[]]) => {
      const { text, values } = typeof statement === 'string' ? { text: statement, values: undefined } : statement
      return { text, values: Array.isArray(params) ? params : values }
    })
    return { page, statements }
  }
  finally { driver.mockRestore() }
}

type PlanNode = { 'Relation Name'?: string, 'Actual Loops': number, Plans?: PlanNode[] }

function relationScans(node: PlanNode): { name: string, loops: number }[] {
  const scans = node.Plans?.flatMap(relationScans) ?? []
  const name = node['Relation Name']
  return name ? [...scans, { name, loops: node['Actual Loops'] }] : scans
}

it('считает 50 целей на Главной по 5000 строк за один SQL с одним проходом по каждой таблице', async () => {
  const sections: Awaited<ReturnType<typeof seedSection>>[] = []
  for (let sectionIndex = 0; sectionIndex < 5; sectionIndex++) sections.push(await seedSection(sectionIndex))

  const { page, statements } = await readMeasuredHome(pool)
  expect(page.sections.flatMap(section => section.goals ?? [])).toHaveLength(50)
  for (const { sectionId, expected } of sections) {
    const goals = page.sections.find(section => section.id === sectionId)?.goals
    expect(goals).toHaveLength(expected.length)
    expect(goals).toEqual(expect.arrayContaining(expected.map(goal => expect.objectContaining(goal))))
  }

  const aggregateQueries = statements.filter(({ text }) => /\bfilter\s*\(\s*where\b/i.test(text)
    && sections.some(({ relationName }) => text.includes(relationName)))
  expect(aggregateQueries).toHaveLength(1)
  const [aggregate] = aggregateQueries
  // План выполняется после замера. Нас интересует количество проходов, тип сканирования может меняться.
  const plan = await pool.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
    `EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) ${aggregate!.text}`, aggregate!.values,
  )
  const scans = relationScans(plan.rows[0]!['QUERY PLAN'][0]!.Plan)
  expect(scans).toHaveLength(sections.length)
  expect(scans).toEqual(expect.arrayContaining(sections.map(({ relationName }) => ({ name: relationName, loops: 1 }))))
})
