import { randomUUID } from 'node:crypto'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { aroundAll, expect, it } from 'vitest'
import type { FileInfo } from '../shared/files'
import { db } from '../server/db'
import { checkPhotos, modelPhotos } from '../server/files/photos'
import { avif, gif, gpsExif, jpeg, jpegSegment, location, png, uint32, webp } from './image-fixtures'
import { type AdminHttp, withAdminHttp } from './users-http'

const stillGif = Buffer.from('47494638396101000100800000000000ffffff2c00000000010001000002024401003b', 'hex')
const heic = Buffer.concat([uint32(20), Buffer.from('ftypheic'), Buffer.alloc(4), Buffer.from('mif1')])
let pool: AdminHttp['pool']
let directory: string
let base: string
let cookie: string

aroundAll(run => withAdminHttp(async user => {
  pool = user.pool
  directory = user.filesDir
  base = user.origin
  cookie = user.cookie
  await run()
}), 45_000)

function sendFile(name: string, data: Buffer, photo: boolean, clientId = randomUUID(), contentType = 'application/octet-stream') {
  return fetch(`${base}/api/files`, {
    method: 'POST',
    headers: {
      'cookie': cookie,
      'Origin': base,
      'X-NoteAI': '1',
      'X-NoteAI-Client-Id': clientId,
      'X-NoteAI-File-Name': encodeURIComponent(name),
      'Content-Type': contentType,
      ...(photo ? { 'X-NoteAI-Photo': '1' } : {}),
    },
    body: new Uint8Array(data),
    signal: AbortSignal.timeout(5000),
  })
}

async function upload(...args: Parameters<typeof sendFile>): Promise<FileInfo> {
  const response = await sendFile(...args)
  const body = await response.text()
  expect(response.status, body).toBe(200)
  return JSON.parse(body) as FileInfo
}

async function invalidPhoto(response: Response) {
  const body = await response.text()
  expect(response.status, body).toBe(400)
  expect(JSON.parse(body)).toMatchObject({ error: { code: 'VALIDATION', message: expect.stringContaining('PNG, JPEG, WebP и GIF') } })
}

it('проверяет формат фото по байтам и сохраняет очищенный JPEG для показа и модели', async () => {
  const exif = jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), gpsExif(6)]))
  const image = await upload('../Кадр[1].jpeg', jpeg(exif), true, undefined, 'text/html')
  expect(image).toMatchObject({ name: 'Кадр_1_.jpeg', type: 'image/jpeg', width: 2, height: 3 })
  const saved = await readFile(join(directory, image.id))
  expect(saved).toHaveLength(image.size)
  expect(saved.includes(location)).toBe(false)
  const diskResponse = await fetch(`${base}/api/files/${image.id}`, { headers: { cookie }, signal: AbortSignal.timeout(5000) })
  expect(diskResponse.status).toBe(200)
  expect(diskResponse.headers.get('content-type')).toBe('image/jpeg')
  expect(Buffer.from(await diskResponse.arrayBuffer())).toEqual(saved)
  await expect(modelPhotos([image], new AbortController().signal)).resolves.toEqual([{ type: 'image/jpeg', data: saved }])
})

it.each([
  ['обычный файл', Buffer.from('Документ')],
  ['HEIC', heic],
  ['AVIF', avif()],
  ['анимированный GIF', gif()],
  ['анимированный WebP', webp([], 0, true)],
  ['APNG', png([], true)],
  ['оборванный PNG', png().subarray(0, 30)],
] as const)('отклоняет %s без записи файла и квитанции', async (_label, data) => {
  const clientId = randomUUID()
  const before = (await readdir(directory)).sort()
  await invalidPhoto(await sendFile('Фото.png', data, true, clientId, 'image/png'))
  expect((await readdir(directory)).sort()).toEqual(before)
  expect((await pool.query('select id from app.files where client_id = $1', [clientId])).rows).toEqual([])
})

it('сохраняет первую квитанцию при повторе и заново проверяет пригодность прежнего файла', async () => {
  const compatibleId = randomUUID()
  const [first, parallel] = await Promise.all([
    upload('Схема.png', png(), true, compatibleId),
    upload('Схема.png', png(), true, compatibleId),
  ])
  expect(parallel).toEqual(first)
  expect(await upload('Другое имя.gif', gif(), true, compatibleId)).toEqual(first)

  const oldId = randomUUID()
  const old = await upload('Кадры.gif', gif(), false, oldId)
  expect(old.type).toBe('image/gif')
  const before = (await readdir(directory)).sort()
  await invalidPhoto(await sendFile('Кадр.png', png(), true, oldId))
  expect(await upload('Другое имя.png', png(), false, oldId)).toEqual(old)
  expect((await readdir(directory)).sort()).toEqual(before)
  await expect(checkPhotos(db(pool), [old.id])).rejects.toMatchObject({ code: 'VALIDATION' })
})

it('сохраняет порядок метаданных пяти разных фото и проверяет список идентификаторов', async () => {
  const listed = await Promise.all([
    upload('Картинка.png', png(), true),
    upload('Картинка.webp', webp(), true),
    upload('Картинка.gif', stillGif, true),
    upload('Картинка.jpeg', jpeg(), true),
    upload('Вложение.png', png(), false),
  ])
  listed.reverse()
  const ids = listed.map(file => file.id)
  const database = db(pool)
  await expect(database.transaction(tx => checkPhotos(tx, ids))).resolves.toEqual(listed)
  await expect(checkPhotos(database, [...ids, randomUUID()])).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(checkPhotos(database, [ids[0]!, ids[0]!.toUpperCase()])).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(checkPhotos(database, ['не UUID'])).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(checkPhotos(database, [])).resolves.toEqual([])
})

it('безопасно сообщает о пропаже фото и заново проверяет байты файла из хранилища', async () => {
  const database = db(pool)
  const file = await upload('Фигура.png', png(), true)
  const [checked] = await checkPhotos(database, [file.id])
  const path = join(directory, file.id)
  const signal = new AbortController().signal
  await writeFile(path, Buffer.alloc(file.size))
  await expect(checkPhotos(database, [file.id])).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(modelPhotos([checked!], signal)).rejects.toMatchObject({ code: 'VALIDATION' })

  await rm(path)
  const missing = { code: 'NOT_FOUND', message: 'Фото недоступно. Загрузите его снова.' }
  await expect(checkPhotos(database, [randomUUID()])).rejects.toMatchObject(missing)
  await expect(checkPhotos(database, [file.id])).rejects.toMatchObject(missing)
  await expect(modelPhotos([checked!], signal)).rejects.toMatchObject(missing)
})
