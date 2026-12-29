import { Pool } from 'pg'
import { prepareExport } from '../server/export'
import { replaceArchive } from '../server/restore'
import { inspectArchive } from '../server/restore/preview'

const operation = process.argv[2]
const url = new URL(process.env.ARCHIVE_TEST_URL ?? '')
if (url.host !== '127.0.0.1:15433' || !/^\/noteai_test_[0-9a-f]{32}$/.test(url.pathname)
  || (operation !== 'export' && operation !== 'restore') || (operation === 'restore' && !process.env.NOTEAI_FILES_DIR)) {
  throw new Error('Для замера нужна временная база теста, для восстановления ещё и отдельная папка.')
}
const pool = new Pool({ connectionString: url.href })
const settings = { pool, timeZone: 'UTC', currency: 'CAD' }
const signal = new AbortController().signal

// Каждый замер запускается в своём процессе с ограниченным размером кучи.
async function measure(operation: () => Promise<object>) {
  global.gc?.()
  const before = process.memoryUsage()
  let heap = before.heapUsed
  let rss = before.rss
  function sample() {
    const usage = process.memoryUsage()
    heap = Math.max(heap, usage.heapUsed)
    rss = Math.max(rss, usage.rss)
  }
  const timer = setInterval(sample, 25)
  const start = Date.now()
  try {
    const result = await operation()
    sample()
    console.log(JSON.stringify({ ...result, ms: Date.now() - start, heap: heap - before.heapUsed, rss: rss - before.rss }))
  }
  finally { clearInterval(timer) }
}

async function readExport() {
  const archive = await prepareExport(settings, signal)
  let size = 0
  let copies = 0
  let tail = ''
  try {
    for await (const chunk of archive.stream) {
      size += chunk.length
      const part = tail + Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length).toString('latin1')
      copies += part.match(/:row:/g)?.length ?? 0
      tail = part.slice(-4)
    }
    return { size, copies }
  }
  finally { await archive.dispose() }
}

try {
  if (operation === 'export') await measure(readExport)
  else {
    // Подготовка исходного ZIP не входит в замер восстановления.
    const snapshot = await prepareExport(settings, signal)
    try {
      await measure(async () => {
        const staged = await inspectArchive(snapshot.stream, signal)
        try { await replaceArchive(settings, staged, signal) }
        finally { await staged.dispose() }
        return { size: snapshot.manifestSize }
      })
    }
    finally { await snapshot.dispose() }
  }
}
finally { await pool.end() }
