import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { createApp, toNodeListener } from 'h3'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { FileInfo } from '../shared/files'
import { createChat } from '../server/assistant/chat'
import { setPassword } from '../server/auth'
import { createApi } from '../server/http/api'
import { useTestDatabase } from './database'
import { gpsExif, jpeg, jpegPixels, jpegSegment, location, pngChunk } from './image-fixtures'

const pool = useTestDatabase()
const timeZone = 'Europe/Moscow'
const chat = createChat({ pool, timeZone, provider: { start() { throw new Error('Вызов модели не нужен') } } })
const binary = Buffer.from([0x00, 0x04, 0xff, 0x0a])
const octetStream = 'application/octet-stream'
const sizeLimit = 50 * 1024 * 1024
let api: ReturnType<typeof createApi> | undefined
let server: Server | undefined
let tempRoot: string | undefined
let filesDir: string
let base: string
let cookie: string

beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'noteai-http-files-'))
  filesDir = await mkdtemp(join(tempRoot, 'store-'))
  vi.stubEnv('NOTEAI_FILES_DIR', filesDir)
  vi.stubEnv('NOTEAI_LOCAL_ACCESS', '0')
  api = createApi(pool, chat, timeZone)
  const app = createApp().use(api.guard).use(api.handler)
  const password = randomUUID()
  await setPassword(pool, password)
  server = createServer(toNodeListener(app))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Нет локального порта')
  base = `http://127.0.0.1:${address.port}`
  const response = await sendJson('auth/login', { password, mode: 'cookie' }, { 'X-NoteAI': '1', Origin: base })
  await jsonResponse(response)
  const session = response.headers.get('set-cookie')?.split(';', 1)[0]
  if (!session) throw new Error('Ответ входа не содержит cookie')
  cookie = session
})

afterAll(async () => {
  try {
    api?.close()
    server?.closeAllConnections()
    const activeServer = server
    if (activeServer?.listening) await new Promise<void>(resolve => activeServer.close(() => resolve()))
    await chat.close()
  }
  finally {
    vi.unstubAllEnvs()
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  }
})

function browserHeaders() {
  return { cookie, 'X-NoteAI': '1', Origin: base }
}

function sendJson(path: string, input?: unknown, headers: Record<string, string> = browserHeaders()) {
  return fetch(base + '/api/' + path, {
    method: input === undefined ? 'GET' : 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(5000),
  })
}

async function jsonResponse<T = unknown>(response: Response, status = 200): Promise<T> {
  const text = await response.text()
  expect(response.status, text).toBe(status)
  return JSON.parse(text) as T
}

function uploadHeaders(name: string, clientId: string, contentType = octetStream) {
  return {
    'Content-Type': contentType,
    'X-NoteAI-Client-Id': clientId,
    'X-NoteAI-File-Name': encodeURIComponent(name),
  }
}

type UploadOptions = {
  clientId?: string
  contentType?: string
  headers?: Record<string, string>
}

function sendFile(name: string, bytes: Buffer, {
  clientId = randomUUID(), contentType = octetStream, headers = browserHeaders(),
}: UploadOptions = {}) {
  return fetch(base + '/api/files', {
    method: 'POST',
    headers: { ...headers, ...uploadHeaders(name, clientId, contentType) },
    body: new Uint8Array(bytes),
    signal: AbortSignal.timeout(5000),
  })
}

async function upload(name: string, bytes: Buffer, options?: UploadOptions) {
  return jsonResponse<FileInfo>(await sendFile(name, bytes, options))
}

function getFile(id: string, query = '', headers: Record<string, string> = { cookie }) {
  return fetch(base + '/api/files/' + id + query, { headers, signal: AbortSignal.timeout(5000) })
}

async function expectDownload(response: Response, file: FileInfo, bytes: Buffer, disposition: 'inline' | 'attachment') {
  expect(response.status).toBe(200)
  expect(response.headers.get('Content-Type')).toBe(file.type)
  const cache = response.headers.get('Cache-Control')?.split(',').map(directive => directive.trim())
  expect(cache).toContain('private')
  expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
  const header = response.headers.get('Content-Disposition') ?? ''
  expect(header.split(';', 1)[0]).toBe(disposition)
  const filename = /;\s*filename\*=UTF-8''([^;]+)/i.exec(header)?.[1]
  expect(decodeURIComponent(filename ?? '')).toBe(file.name)
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes)
}

async function storedNames() {
  return (await readdir(filesDir)).sort()
}

async function fileRows(clientId: string) {
  const result = await pool.query(
    'select id, name, type, size, width, height, sha256, client_id, created_at from app.files where client_id = $1',
    [clientId],
  )
  return result.rows
}

function openUpload(name: string, contentLength?: number) {
  const clientId = randomUUID()
  const request = httpRequest(base + '/api/files', {
    method: 'POST',
    headers: {
      ...browserHeaders(),
      ...uploadHeaders(name, clientId),
      ...(contentLength === undefined ? { 'Transfer-Encoding': 'chunked' } : { 'Content-Length': contentLength }),
    },
    signal: AbortSignal.timeout(8000),
  })
  const response = new Promise<{ status: number | undefined, body: string } | null>((resolve) => {
    request.once('error', () => resolve(null))
    request.once('response', (incoming) => {
      let body = ''
      incoming.setEncoding('utf8')
      incoming.on('data', chunk => body += chunk)
      incoming.once('end', () => resolve({ status: incoming.statusCode, body }))
      incoming.once('error', () => resolve(null))
    })
  })
  return { request, response, clientId }
}

async function partialSize(before: string[]) {
  const added = (await storedNames()).filter(name => !before.includes(name))
  if (added.length !== 1) return -1
  return (await stat(join(filesDir, added[0]!))).size
}

function makePng(width: number, height: number) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const scanlines = Buffer.alloc(height * (1 + width * 3))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(scanlines)),
    pngChunk('IEND'),
  ])
}

function makePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 32 48] >>',
  ]
  let contents = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = contents.length
    contents += `${index + 1} 0 obj\n${object}\nendobj\n`
    return String(offset).padStart(10, '0') + ' 00000 n \n'
  })
  const xref = contents.length
  contents += `xref\n0 4\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(contents)
}

it('требует вход на всех маршрутах файлов и проверяет CSRF для запросов с cookie', async () => {
  const existing = await upload('Образец.bin', binary)
  const before = await storedNames()
  const clientId = randomUUID()
  const unauthorized = { error: { code: 'UNAUTHORIZED' } }
  const forbidden = { error: { code: 'FORBIDDEN' } }
  const denied = await sendFile('Недоступный.bin', binary, { clientId, headers: {} })
  expect(await jsonResponse(denied, 401)).toMatchObject(unauthorized)
  expect(await jsonResponse(await getFile(existing.id, '', {}), 401)).toMatchObject(unauthorized)
  const names = { names: [existing.name] }
  expect(await jsonResponse(await sendJson('files/resolve', names, {}), 401)).toMatchObject(unauthorized)
  const attempts: Record<string, string>[] = [{ cookie, Origin: base }, { ...browserHeaders(), Origin: 'https://other.invalid' }]
  for (const headers of attempts) {
    const uploadResponse = await sendFile('Недоступный.bin', binary, { clientId, headers })
    expect(await jsonResponse(uploadResponse, 403)).toMatchObject(forbidden)
    const resolveResponse = await sendJson('files/resolve', names, headers)
    expect(await jsonResponse(resolveResponse, 403)).toMatchObject(forbidden)
  }
  expect(await fileRows(clientId)).toEqual([])
  expect(await storedNames()).toEqual(before)
})

it('обезвреживает пути, скобки и управляющие символы, сохраняет расширение в пределах 200 символов', async () => {
  const before = await storedNames()
  const ids = []
  for (const [input, name] of [
    ['../Узел[1]|.txt', 'Узел_1__.txt'],
    ['C:\\путь\\Строка\r\n\0.bin', 'Строка___.bin'],
    ['Без расширения', 'Без расширения.bin'],
    ['ф'.repeat(210) + '.txt', 'ф'.repeat(196) + '.txt'],
  ] as const) {
    const file = await upload(input, binary)
    expect(file).toEqual({ id: expect.any(String), name, type: octetStream, size: binary.length, width: null, height: null })
    ids.push(file.id)
    await expectDownload(await getFile(file.id), file, binary, 'attachment')
  }
  expect(await storedNames()).toEqual([...before, ...ids].sort())
  expect(await readdir(tempRoot!)).toEqual([basename(filesDir)])
})

it('выдаёт уникальные имена при одновременной загрузке, включая имена в разном регистре', async () => {
  const before = await storedNames()
  const otherBytes = Buffer.from('Другие байты')
  const [first, second] = await Promise.all([
    upload('Блок.bin', binary),
    upload('бЛОК.BIN', otherBytes),
  ])
  expect([
    ['Блок.bin', 'бЛОК 2.BIN'],
    ['Блок 2.bin', 'бЛОК.BIN'],
  ]).toContainEqual([first.name, second.name])
  const third = await upload('Блок.bin', binary)
  expect(third.name).toBe('Блок 3.bin')
  expect(new Set([first.id, second.id, third.id]).size).toBe(3)
  expect(await storedNames()).toEqual([...before, first.id, second.id, third.id].sort())
  await expectDownload(await getFile(first.id), first, binary, 'attachment')
  await expectDownload(await getFile(second.id), second, otherBytes, 'attachment')
  await expectDownload(await getFile(third.id), third, binary, 'attachment')
})

it('возвращает одну квитанцию при параллельной и повторной отправке clientId', async () => {
  const before = await storedNames()
  const clientId = randomUUID()
  const options = { clientId }
  const [first, second] = await Promise.all([
    upload('Повтор.bin', binary, options),
    upload('Повтор.bin', binary, options),
  ])
  expect(second).toEqual(first)
  expect(await upload('Другое имя.bin', Buffer.from('Другие байты'), options)).toEqual(first)
  expect(first).toEqual({ id: expect.any(String), name: 'Повтор.bin', type: octetStream, size: binary.length, width: null, height: null })
  expect(await fileRows(clientId)).toEqual([{
    ...first,
    sha256: createHash('sha256').update(binary).digest('hex'),
    client_id: clientId,
    created_at: expect.any(Date),
  }])
  expect(await storedNames()).toEqual([...before, first.id].sort())
  await expectDownload(await getFile(first.id), first, binary, 'attachment')
})

it('пишет поток без открытой транзакции и даёт сохранить запись до завершения загрузки', async () => {
  const before = await storedNames()
  const pending = openUpload('Поток.bin')
  try {
    pending.request.write(binary)
    await expect.poll(() => partialSize(before)).toBe(binary.length)
    const active = await pool.query(`
      select pid, state from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid() and xact_start is not null
    `)
    expect(active.rows).toEqual([])
    expect(await fileRows(pending.clientId)).toEqual([])
    const result = await jsonResponse<{ refs: { draft: string } }>(await sendJson('planner/entries', {
      clientId: randomUUID(), commands: [{ op: 'create', area: 'notes', ref: 'draft', title: 'Параллельная запись' }],
    }))
    const note = await jsonResponse(await sendJson('planner/entries?id=' + result.refs.draft))
    expect(note).toMatchObject({ entry: { title: 'Параллельная запись' } })
    pending.request.end(binary)
    const reply = await pending.response
    expect(reply?.status, reply?.body).toBe(200)
    const file = JSON.parse(reply!.body) as FileInfo
    expect(file.size).toBe(binary.length * 2)
    expect(await storedNames()).toEqual([...before, file.id].sort())
    await expectDownload(await getFile(file.id), file, Buffer.concat([binary, binary]), 'attachment')
  }
  finally {
    pending.request.destroy()
  }
})

it('очищает временный файл и не сохраняет строку при обрыве потока', async () => {
  const before = await storedNames()
  const pending = openUpload('Обрыв.bin')
  try {
    pending.request.write(binary)
    await expect.poll(() => partialSize(before)).toBe(binary.length)
    pending.request.destroy()
    expect(await pending.response).toBeNull()
    await expect.poll(storedNames).toEqual(before)
    expect(await fileRows(pending.clientId)).toEqual([])
  }
  finally {
    pending.request.destroy()
  }
})

it('отвечает 413 на заявленную длину больше 50 МиБ до чтения тела', async () => {
  const before = await storedNames()
  const pending = openUpload('Заявленный размер.bin', sizeLimit + 1)
  try {
    pending.request.flushHeaders()
    expect((await pending.response)?.status).toBe(413)
    expect(await fileRows(pending.clientId)).toEqual([])
    expect(await storedNames()).toEqual(before)
  }
  finally {
    pending.request.destroy()
  }
})

it('ограничивает фактический размер чанков без Content-Length и очищает временный файл', async () => {
  const before = await storedNames()
  const pending = openUpload('Избыточный поток.bin')
  try {
    const chunk = Buffer.alloc(1024 * 1024)
    for (let sent = 0; sent < sizeLimit; sent += chunk.length) {
      if (!pending.request.write(chunk)) await once(pending.request, 'drain')
    }
    await expect.poll(() => partialSize(before), { timeout: 3000 }).toBe(sizeLimit)
    pending.request.end(Buffer.alloc(1))
    expect((await pending.response)?.status).toBe(413)
    await expect.poll(storedNames).toEqual(before)
    expect(await fileRows(pending.clientId)).toEqual([])
  }
  finally {
    pending.request.destroy()
  }
})

it('определяет PNG и PDF по байтам и отдаёт их inline либо скачиванием по запросу', async () => {
  const png = makePng(3, 5)
  const image = await upload('Схема (версия 2).data', png, { contentType: 'text/html' })
  expect(image).toEqual({ id: expect.any(String), name: 'Схема (версия 2).data', type: 'image/png', size: png.length, width: 3, height: 5 })
  await expectDownload(await getFile(image.id), image, png, 'inline')
  await expectDownload(await getFile(image.id, '?download=1'), image, png, 'attachment')

  const pdf = makePdf()
  const document = await upload('Лист.pdf', pdf, { contentType: 'image/png' })
  expect(document).toEqual({ id: expect.any(String), name: 'Лист.pdf', type: 'application/pdf', size: pdf.length, width: null, height: null })
  await expectDownload(await getFile(document.id), document, pdf, 'inline')
  await expectDownload(await getFile(document.id, '?download=1'), document, pdf, 'attachment')
})

it('выдаёт очищенный JPEG без геометки и сохраняет в БД его размер и SHA-256', async () => {
  const clientId = randomUUID()
  const original = jpeg(jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), gpsExif(6)])))
  const image = await upload('Кадр.jpg', original, { clientId })
  const saved = await readFile(join(filesDir, image.id))
  expect(saved).toHaveLength(image.size)
  expect(saved.length).toBeLessThan(original.length)
  expect(saved.includes(location)).toBe(false)
  expect(saved.subarray(-jpegPixels.length)).toEqual(jpegPixels)
  expect(await fileRows(clientId)).toMatchObject([{
    id: image.id, type: 'image/jpeg', width: 2, height: 3, size: saved.length,
    sha256: createHash('sha256').update(saved).digest('hex'),
  }])
  await expectDownload(await getFile(image.id), image, saved, 'inline')
})

it('скачивает HTML, SVG, повреждённое изображение и неизвестные байты как octet-stream', async () => {
  const fixtures = [
    { name: 'Страница.html', type: 'text/html', bytes: Buffer.from('<!doctype html><title>Страница</title>') },
    { name: 'Фигура.svg', type: 'image/svg+xml', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>') },
    { name: 'Обрезанное.png', type: 'image/png', bytes: makePng(3, 5).subarray(0, 30) },
    { name: 'Неизвестный.pdf', type: 'application/pdf', bytes: binary },
  ]
  for (const { name, type, bytes } of fixtures) {
    const file = await upload(name, bytes, { contentType: type })
    expect(file).toEqual({ id: expect.any(String), name, type: octetStream, size: bytes.length, width: null, height: null })
    await expectDownload(await getFile(file.id), file, bytes, 'attachment')
  }
})

it('разрешает пачку имён независимо от регистра и пропускает отсутствующие файлы', async () => {
  const image = await upload('Контур.png', makePng(4, 2))
  const other = await upload('Точки.bin', binary)
  const result = await jsonResponse<FileInfo[]>(await sendJson('files/resolve', {
    names: [image.name.toUpperCase(), 'Несуществующий.bin', other.name.toLowerCase()],
  }))
  expect(result).toHaveLength(2)
  expect(result).toEqual(expect.arrayContaining([image, other]))
  expect(await jsonResponse(await sendJson('files/resolve', { names: ['Несуществующий.bin'] }))).toEqual([])
})

it('оповещает второе окно после сохранения ссылки, без имени и содержимого файла в событии', async () => {
  const { refs } = await jsonResponse<{ refs: { row: string } }>(await sendJson('planner/entries', {
    clientId: randomUUID(), commands: [{ op: 'create', area: 'notes', ref: 'row', title: 'Вид с холма' }],
  }))
  const changes: unknown[] = []
  const unsubscribe = chat.subscribe(e => changes.push(e))
  const windowId = randomUUID()
  try {
    const image = await upload('Первый план.png', makePng(5, 3))
    expect(changes).toEqual([])
    const body = `![[${image.name}]]`
    await jsonResponse(await sendJson('planner/entries', {
      clientId: randomUUID(), commands: [{ op: 'update', id: refs.row, expectedVersion: 1, body }],
    }, { ...browserHeaders(), 'X-NoteAI-Window': windowId }))
    expect(changes).toMatchObject([{ type: 'data_changed', windowId, change: { targets: ['notes'] } }])
    expect(JSON.stringify(changes)).not.toContain(image.name)
    expect(await jsonResponse(await sendJson('planner/entries?id=' + refs.row))).toMatchObject({
      entry: { body, version: 2 }, files: [image],
    })
  }
  finally { unsubscribe() }
})

it.each(['notes', 'planner'] as const)('возвращает метаданные файлов записи %s и восстанавливает вложения при отмене правки', async (area) => {
  const png = makePng(2, 4)
  const image = await upload('Иллюстрация.png', png)
  const other = await upload('Двоичный.bin', binary)
  const namesOnDisk = await storedNames()
  const body = `Текст\n\n![[${image.name}]]\n\n![[${other.name}]]\n\n![[Нет.bin]]`
  const added = await jsonResponse<{ refs: { draft: string } }>(await sendJson('planner/entries', {
    clientId: randomUUID(), commands: [{ op: 'create', area, ref: 'draft', title: 'Запись с файлами', body }],
  }))
  const id = added.refs.draft
  const notePath = 'planner/entries?id=' + id
  const expectedFiles = { files: expect.arrayContaining([image, other]) }
  type Detail = { files: FileInfo[], links: unknown[] }
  const detail = await jsonResponse<Detail>(await sendJson(notePath))
  expect(detail).toMatchObject({ entry: { body, version: 1 }, ...expectedFiles })
  expect(detail.links).toEqual([])
  expect(detail.files).toHaveLength(2)

  const removed = await jsonResponse<{ groupId: string }>(await sendJson('planner/entries', {
    clientId: randomUUID(), commands: [{ op: 'update', id, expectedVersion: 1, body: 'Текст' }],
  }))
  expect(await jsonResponse(await sendJson(notePath))).toMatchObject({ entry: { body: 'Текст', version: 2 }, files: [] })
  expect(await storedNames()).toEqual(namesOnDisk)
  await expectDownload(await getFile(image.id), image, png, 'inline')
  await expectDownload(await getFile(other.id), other, binary, 'attachment')

  await jsonResponse(await sendJson('undo', { clientId: randomUUID(), groupId: removed.groupId }))
  const restored = await jsonResponse<Detail>(await sendJson(notePath))
  expect(restored).toMatchObject({ entry: { body, version: 3 }, ...expectedFiles })
  expect(restored.links).toEqual([])
  expect(restored.files).toHaveLength(2)
  expect(await storedNames()).toEqual(namesOnDisk)
  await expectDownload(await getFile(image.id), image, png, 'inline')
})
