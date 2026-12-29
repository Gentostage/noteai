import { afterEach, expect, it, vi } from 'vitest'
import { prepareFileForUpload } from '../app/utils/heic'
import { maxFileSize } from '../shared/files'
import { gpsExif, jpeg, jpegSegment, uint32, xmp } from './image-fixtures'

const heic = brands('heic', 'mif1')
const originalJpeg = jpeg(jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), gpsExif(6, true)])), jpegSegment(0xe1, xmp))

function brands(major: string, ...compatible: string[]) {
  return Buffer.concat([uint32(16 + 4 * compatible.length), Buffer.from(`ftyp${major}`), uint32(0), Buffer.from(compatible.join(''))])
}

function sample(data: Buffer, name: string, type = '') {
  return new File([new Uint8Array(data)], name, { type })
}

function prepare(file: File) {
  return prepareFileForUpload(file, new AbortController().signal)
}

function browser() {
  const pixels = jpeg()
  const decode = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const release = vi.fn()
  const drawImage = vi.fn()
  const dimensions = vi.fn()
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage }),
    toBlob(resolve: BlobCallback, type: string) {
      dimensions(canvas.width, canvas.height)
      resolve(new Blob([new Uint8Array(pixels)], { type }))
    },
  }
  vi.stubGlobal('Image', class {
    naturalWidth = 3
    naturalHeight = 2
    decode = decode
    removeAttribute = release
  })
  vi.stubGlobal('document', { createElement: () => canvas })
  const open = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:heic')
  const close = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  return { canvas, open, close, decode, dimensions, drawImage, pixels, release }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([
  ['расширению', sample(Buffer.from('Фото'), 'Кадр.HEIF')],
  ['типу', sample(Buffer.from('Фото'), 'Кадр.bin', 'image/heic-sequence')],
  ['главному бренду', sample(heic, 'Кадр.bin', 'application/octet-stream')],
  ['совместимому бренду', sample(brands('xxxx', 'mif1'), 'Кадр')],
])('преобразует HEIC по %s в JPEG с размерами, которые сообщил декодер', async (_label, original) => {
  const { canvas, open, close, dimensions, drawImage, pixels, release } = browser()
  const converted = await prepare(original)
  expect(converted).toMatchObject({ name: 'Кадр.jpg', type: 'image/jpeg' })
  expect(Buffer.from(await converted.arrayBuffer())).toEqual(pixels)
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ type: 'image/heic' }))
  expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0)
  expect(dimensions).toHaveBeenCalledWith(3, 2)
  expect(release).toHaveBeenCalledWith('src')
  expect(close).toHaveBeenCalledWith('blob:heic')
  expect(canvas).toMatchObject({ width: 0, height: 0 })
})

it.each([
  sample(brands('avif', 'mif1'), 'Кадр.avif'),
  sample(brands('mif1', 'avif'), 'Кадр.bin'),
  sample(brands('isom', 'mp42', 'mif1'), 'Ролик.mp4'),
  sample(Buffer.from('ftypheic'), 'Список.txt', 'text/plain'),
])('оставляет файл $name без изменений', async (file) => {
  const { open } = browser()
  expect(await prepare(file)).toBe(file)
  expect(open).not.toHaveBeenCalled()
})

it.each(['браузер не поддерживает HEIC', 'файл повреждён'])('предлагает JPEG или PNG, если %s', async (reason) => {
  const { decode, close, drawImage } = browser()
  decode.mockRejectedValueOnce(new DOMException(reason, 'EncodingError'))
  await expect(prepare(sample(heic, 'Кадр.heic'))).rejects.toThrow('Сохраните его в JPEG или PNG')
  expect(drawImage).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledOnce()
})

it.each([
  ['JPEG с EXIF и XMP', originalJpeg],
  ['JPEG без завершающего маркера', originalJpeg.subarray(0, -2)],
] as const)('передаёт на загрузку исходный %s', async (_label, data) => {
  const { open } = browser()
  const file = sample(data, 'Кадр.jpeg', 'image/jpeg')
  expect(await prepare(file)).toBe(file)
  expect(open).not.toHaveBeenCalled()
})

it('переименовывает JPEG без изменения байтов, если медиатека оставила имя HEIC', async () => {
  const { open } = browser()
  const source = sample(originalJpeg, 'Эскиз.HEIC', 'image/heic')
  const file = await prepare(source)
  expect(file).toMatchObject({ name: 'Эскиз.jpg', type: 'image/jpeg', lastModified: source.lastModified })
  expect(Buffer.from(await file.arrayBuffer())).toEqual(originalJpeg)
  expect(open).not.toHaveBeenCalled()
})

it('проверяет предел размера после преобразования и освобождает canvas', async () => {
  const { canvas } = browser()
  canvas.toBlob = resolve => resolve(Object.defineProperty(new Blob([], { type: 'image/jpeg' }), 'size', { value: maxFileSize + 1 }))
  await expect(prepare(sample(heic, 'Лист.heic'))).rejects.toThrow('больше 50 МБ')
  expect(canvas).toMatchObject({ width: 0, height: 0 })
})

it('обрабатывает HEIC по одному и пропускает отменённый файл', async () => {
  const { decode, open } = browser()
  const started = Promise.withResolvers<undefined>()
  const loading = Promise.withResolvers<undefined>()
  decode.mockImplementationOnce(() => {
    started.resolve(undefined)
    return loading.promise
  })
  const first = prepare(sample(heic, 'Первый.heic'))
  const controller = new AbortController()
  const aborted = expect(prepareFileForUpload(sample(heic, 'Второй.heic'), controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  const third = prepare(sample(heic, 'Третий.heic'))
  await started.promise
  expect(open).toHaveBeenCalledOnce()
  controller.abort()
  loading.resolve(undefined)
  await expect(first).resolves.toMatchObject({ name: 'Первый.jpg' })
  await aborted
  await expect(third).resolves.toMatchObject({ name: 'Третий.jpg' })
  expect(open).toHaveBeenCalledTimes(2)
})
