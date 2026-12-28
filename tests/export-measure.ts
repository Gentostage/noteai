import { Pool } from 'pg'
import { prepareExport } from '../server/export'

const url = new URL(process.env.EXPORT_TEST_URL ?? '')
if (url.host !== '127.0.0.1:5433' || !/^\/noteai_test_[0-9a-f]{32}$/.test(url.pathname)) {
  throw new Error('Для замера нужна временная база теста.')
}
const pool = new Pool({ connectionString: url.href })
try {
  // Отделяем память загрузчика TypeScript от измеряемого окна.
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
  let size = 0
  let copies = 0
  let tail = ''
  try {
    const archive = await prepareExport({ pool, timeZone: 'UTC', currency: 'CAD' }, new AbortController().signal)
    try {
      for await (const chunk of archive.stream) {
        size += chunk.length
        const part = tail + Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length).toString('latin1')
        copies += part.match(/:row:/g)?.length ?? 0
        tail = part.slice(-4)
      }
    }
    finally { await archive.dispose() }
  }
  finally { clearInterval(timer) }
  measure()
  console.log(JSON.stringify({ size, copies, heap: heap - before.heapUsed, rss: rss - before.rss }))
}
finally { await pool.end() }
