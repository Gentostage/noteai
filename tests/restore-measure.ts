import { Pool } from 'pg'
import { prepareExport } from '../server/export'
import { replaceArchive } from '../server/restore'
import { inspectArchive } from '../server/restore/preview'

const url = new URL(process.env.RESTORE_TEST_URL ?? '')
if (url.host !== '127.0.0.1:5433' || !/^\/noteai_test_[0-9a-f]{32}$/.test(url.pathname) || !process.env.NOTEAI_FILES_DIR) {
  throw new Error('Для замера нужны отдельные папка и временная база теста.')
}
const pool = new Pool({ connectionString: url.href })
const settings = { pool, timeZone: 'UTC', currency: 'CAD' }
const signal = new AbortController().signal
try {
  const snapshot = await prepareExport(settings, signal)
  global.gc?.()
  const before = process.memoryUsage()
  let heap = before.heapUsed
  let rss = before.rss
  function measure() {
    const usage = process.memoryUsage()
    heap = Math.max(heap, usage.heapUsed)
    rss = Math.max(rss, usage.rss)
  }
  const timer = setInterval(measure, 25)
  const start = Date.now()
  try {
    const staged = await inspectArchive(snapshot.stream, signal)
    try { await replaceArchive(settings, staged, signal) }
    finally { await staged.dispose() }
    measure()
    console.log(JSON.stringify({ ms: Date.now() - start, size: snapshot.manifestSize, heap: heap - before.heapUsed, rss: rss - before.rss }))
  }
  finally {
    clearInterval(timer)
    await snapshot.dispose()
  }
}
finally { await pool.end() }
