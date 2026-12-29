import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { applyPlan } from '../server/engine'
import { column, table } from '../server/engine/names'
import { useTestDatabase } from './database'

const pool = useTestDatabase()

it('30 000 строк проходят в CSV и JSON без загрузки всей таблицы или архива в память', async () => {
  const count = 30000
  const length = 4096
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Фонд', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Каталог', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Фрагмент', type: 'text', ref: 'f' },
  ], { pool, clientId: randomUUID(), source: 'Тест большого набора' })
  await db(pool).execute(sql`insert into ${table(refs.t!)} (${column(refs.f!)})
    select ':row:' || i || repeat('x', ${length}) from generate_series(1, ${count}::int) i`)

  // Куча дочернего процесса меньше одного несжатого набора. Её размер и
  // пик RSS не зависят от того, какие тесты Vitest запускал перед этим.
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--max-old-space-size=96', '--expose-gc', '--import', 'tsx', 'tests/archive-measure.ts', 'export',
  ], {
    env: { PATH: process.env.PATH, ARCHIVE_TEST_URL: pool.options.connectionString },
  })
  const { size, copies, heap, rss } = JSON.parse(stdout)
  const mib = (bytes: number) => (bytes / (1024 ** 2)).toFixed(1)
  console.info(`Экспорт ${count} строк, ZIP ${mib(size)} МиБ, пик прироста heap ${mib(heap)} МиБ, RSS ${mib(rss)} МиБ`)
  expect(copies).toBe(count * 2)
  expect(size).toBeGreaterThan(count * length * 2)
  // Запас на GC и пулы Node. Даже одна полная копия исходных строк больше.
  expect(heap).toBeLessThan(count * length)
  expect(rss).toBeLessThan(count * length * 1.5)
}, 45_000)
