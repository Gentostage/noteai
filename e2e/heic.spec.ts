import type { Locator, Page } from '@playwright/test'
import { gpsExif, jpeg, jpegSegment, location, uint32 } from '../tests/image-fixtures'
import { editNote, entry, noteText, openNote, openTasks, readEntry, seedEntries, taskText } from './entries'
import { expect, openApp, openChat, test } from './server'

const heic = Buffer.concat([uint32(20), Buffer.from('ftypheic'), uint32(0), Buffer.from('mif1'), Buffer.from(location)])
const rotated = jpeg(jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), gpsExif(6)])))

async function simulateHeifDecoder(page: Page) {
  // Chromium не декодирует HEIC. Подменяем декодер для тестового снимка, canvas и отправка настоящие.
  await page.addInitScript((image) => {
    const heifUrls = new Map<string, Blob>()
    const createObjectURL = URL.createObjectURL
    URL.createObjectURL = (blob) => {
      const url = createObjectURL(blob)
      if (blob instanceof Blob && blob.type === 'image/heic') heifUrls.set(url, blob)
      return url
    }
    const decode = HTMLImageElement.prototype.decode
    HTMLImageElement.prototype.decode = async function () {
      const file = heifUrls.get(this.src)
      heifUrls.delete(this.src)
      if (file && await file.slice(4, 12).text() === 'ftypheic') this.src = image
      return decode.call(this)
    }
  }, 'data:image/jpeg;base64,' + rotated.toString('base64'))
}

function watchUploads(page: Page) {
  const uploads: { name: string, data: Buffer | null }[] = []
  page.on('request', (request) => {
    if (request.method() !== 'POST' || new URL(request.url()).pathname !== '/api/files') return
    uploads.push({ name: decodeURIComponent(request.headers()['x-noteai-file-name'] ?? ''), data: request.postDataBuffer() })
  })
  return uploads
}

async function attach(target: Locator, event: 'paste' | 'drop', name: string, data = heic) {
  await target.evaluate((element, { event, name, data }) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([Uint8Array.from(data)], name))
    element.dispatchEvent(event === 'paste'
      ? new ClipboardEvent(event, { bubbles: true, cancelable: true, clipboardData: transfer })
      : new DragEvent(event, { bubbles: true, cancelable: true, dataTransfer: transfer, clientY: element.getBoundingClientRect().top }))
  }, { event, name, data: [...data] })
}

function expectJpeg(data: Buffer | null) {
  expect(data?.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))
  expect(data?.includes(location)).toBe(false)
}

test('Чат преобразует HEIC без геометок и отправляет JPEG из медиатеки как есть', async ({ app, page }) => {
  await simulateHeifDecoder(page)
  await openApp(page, app)
  await openChat(page)
  const uploads = watchUploads(page)
  const chat = page.getByTestId('chat-pane')
  const picker = chat.locator('input[type=file]')
  await expect(picker).toHaveAttribute('accept', 'image/jpeg,image/png,image/webp,image/gif')
  await expect(chat.getByRole('button', { name: 'Добавить фото', exact: true })).toBeEnabled()
  await picker.setInputFiles({ name: 'Медиатека.jpeg', mimeType: 'image/jpeg', buffer: rotated })
  await expect(chat.getByRole('img', { name: 'Медиатека.jpeg', exact: true })).toHaveJSProperty('naturalHeight', 3)

  const message = chat.getByRole('textbox', { name: 'Сообщение' })
  await attach(message, 'paste', 'Схема.bin')
  const photo = chat.getByRole('img', { name: 'Схема.jpg', exact: true })
  await expect(photo).toHaveJSProperty('naturalWidth', 2)
  await expect(photo).toHaveJSProperty('naturalHeight', 3)
  await attach(message, 'paste', 'Повреждённый.heic', Buffer.from('Повреждённый снимок'))
  await expect(chat.getByRole('alert')).toContainText('Сохраните его в JPEG или PNG')

  expect(uploads.map(upload => upload.name)).toEqual(['Медиатека.jpeg', 'Схема.jpg'])
  expect(uploads[0]!.data).toEqual(rotated)
  expectJpeg(uploads[1]!.data)
})

test('JPEG без завершающего маркера загружается в заметку как файл', async ({ app, page }) => {
  const { entries: [note] } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', title: 'Пробный снимок' },
  ])
  await openNote(page, note!.id, 'Пробный снимок')
  const uploads = watchUploads(page)
  const data = jpeg().subarray(0, -2)
  await attach(noteText(page), 'paste', 'Лист.jpg', data)
  await expect.poll(async () => (await readEntry(page.request, app.origin, note!.id)).files)
    .toMatchObject([{ name: 'Лист.jpg', size: data.length, type: 'application/octet-stream' }])
  expect(uploads).toEqual([{ name: 'Лист.jpg', data }])
})

test('Редактор заметки и ежедневника прикрепляет к записи преобразованное фото', async ({ app, page }) => {
  await simulateHeifDecoder(page)
  const { entries: [note, task] } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', title: 'Пробный оттиск', body: 'Сверить результат.' },
    { op: 'create', area: 'planner', title: 'Осмотреть макет', body: 'Сверить с чертежом.', done: false },
  ])
  const uploads = watchUploads(page)
  await openNote(page, note!.id, 'Пробный оттиск')
  await editNote(page)
  await attach(noteText(page), 'paste', 'Оттиск.HEIC')
  await expect(noteText(page).getByRole('img', { name: 'Оттиск.jpg', exact: true })).toBeVisible()
  await expect.poll(async () => (await readEntry(page.request, app.origin, note!.id)).entry.body).toContain('![[Оттиск.jpg]]')

  await entry(await openTasks(page), task!.id).click()
  await expect(taskText(page)).toBeVisible()
  await attach(taskText(page), 'drop', 'Макет.heif')
  await expect(taskText(page).getByRole('img', { name: 'Макет.jpg', exact: true })).toBeVisible()
  await expect.poll(async () => (await readEntry(page.request, app.origin, task!.id)).entry.body).toContain('![[Макет.jpg]]')

  expect(uploads.map(upload => upload.name)).toEqual(['Оттиск.jpg', 'Макет.jpg'])
  for (const upload of uploads) expectJpeg(upload.data)
})
