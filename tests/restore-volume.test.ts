import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { applyPlan } from '../server/engine'
import { column, table } from '../server/engine/names'
import { useTestDatabase } from './database'
import { context, privateStore } from './restore-fixture'

const pool = useTestDatabase()
const root = privateStore()

it('восстанавливает 24 тысячи строк с резервной копией при куче меньше JSON', async () => {
  const count = 24000
  const length = 4608
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Чертежи', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Обозначения', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Строка', type: 'text', ref: 'f' },
  ], context(pool))
  const t = table(refs.t!)
  const c = column(refs.f!)
  await db(pool).execute(sql`insert into ${t} (${c})
    select i || repeat('s', ${length}::int) from generate_series(1, ${count}::int) i`)
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--max-old-space-size=96', '--expose-gc', '--import', 'tsx', 'tests/archive-measure.ts', 'restore',
  ], {
    env: { PATH: process.env.PATH, ARCHIVE_TEST_URL: pool.options.connectionString, NOTEAI_FILES_DIR: root() },
  })
  const { ms, size, heap, rss } = JSON.parse(stdout)
  const mib = (bytes: number) => (bytes / (1024 ** 2)).toFixed(1)
  console.info(`Восстановление ${count} строк за ${ms} мс, JSON ${mib(size)} МиБ, пик прироста heap ${mib(heap)} МиБ, RSS ${mib(rss)} МиБ`)
  expect(size).toBeGreaterThan(96 * 1024 ** 2)
  expect(heap).toBeLessThan(size)
  expect(rss).toBeLessThan(size * 1.6)
  expect((await db(pool).execute(sql`select count(*)::int as n, count(distinct ${c})::int as different from ${t}`)).rows)
    .toEqual([{ n: count, different: count }])
}, 75000)
