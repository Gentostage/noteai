import { maxFileSize } from '../../shared/files'

const heifExtension = /\.hei[cf]$/i
const heifMime = /^image\/hei[cf](?:-sequence)?$/i
const hevcBrands = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'])
const heifBrands = new Set(['mif1', 'msf1', 'mif2', 'msf2'])
const avifBrands = new Set(['avif', 'avis'])
const videoBrand = /^(?:isom|iso[2-9]|mp4[12]|3g..|qt {2}|M4[AVP] )$/
const heifError = 'Не удалось открыть фото HEIC или HEIF. Сохраните его в JPEG или PNG и выберите снова.'

export class FilePreparationError extends Error {}

export function hasHeifNameOrType(file: File) {
  return heifExtension.test(file.name) || heifMime.test(file.type)
}

function jpegName(name: string) {
  const base = name.replace(/\.[^.]+$/, '')
  return (base || 'Фото') + '.jpg'
}

function brand(bytes: Uint8Array, offset: number) {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4))
}

function heifContainer(header: Uint8Array) {
  if (brand(header, 4) !== 'ftyp') return false
  const view = new DataView(header.buffer)
  const size = view.getUint32(0)
  const offset = size === 1 ? 16 : 8
  if (header.length < offset + 4) return false
  const major = brand(header, offset)
  if (avifBrands.has(major) || videoBrand.test(major)) return false

  // Не читаем весь файл из-за неверной длины ftyp или размера 0 (до конца файла).
  const boxSize = size === 1 ? Number(view.getBigUint64(8)) : size || header.length
  const end = Math.min(header.length, boxSize)
  let heif = heifBrands.has(major) || hevcBrands.has(major)
  for (let at = offset + 8; at + 4 <= end; at += 4) {
    const compatible = brand(header, at)
    if (avifBrands.has(compatible)) return false
    heif ||= heifBrands.has(compatible) || hevcBrands.has(compatible)
  }
  return heif
}

async function convertHeif(file: File, signal: AbortSignal): Promise<File> {
  const image = new Image()
  const canvas = document.createElement('canvas')
  try {
    // У файла из буфера или проводника MIME может быть пустым.
    const url = URL.createObjectURL(file.slice(0, file.size, 'image/heic'))
    const release = () => image.removeAttribute('src')
    signal.addEventListener('abort', release, { once: true })
    try {
      image.src = url
      await image.decode()
      signal.throwIfAborted()
      // Браузер применяет ориентацию при рисовании и сообщает размеры с учётом поворота.
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      const context = canvas.getContext('2d', { alpha: false })
      if (!context || !canvas.width || !canvas.height) throw new FilePreparationError(heifError)
      context.drawImage(image, 0, 0)
    }
    finally {
      signal.removeEventListener('abort', release)
      release()
      URL.revokeObjectURL(url)
    }

    const jpeg = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92))
    signal.throwIfAborted()
    if (jpeg?.type !== 'image/jpeg' || !jpeg.size) throw new FilePreparationError(heifError)
    if (jpeg.size > maxFileSize) throw new FilePreparationError('Фото после преобразования больше 50 МБ. Уменьшите его и выберите снова.')
    return new File([jpeg], jpegName(file.name), { type: jpeg.type, lastModified: file.lastModified })
  }
  catch (error) {
    signal.throwIfAborted()
    if (error instanceof FilePreparationError) throw error
    throw new FilePreparationError(heifError)
  }
  finally {
    // Safari освобождает память canvas при сбросе его размеров.
    canvas.width = canvas.height = 0
  }
}

async function prepare(file: File, signal: AbortSignal): Promise<File> {
  signal.throwIfAborted()
  const header = new Uint8Array(await file.slice(0, 1024).arrayBuffer())
  signal.throwIfAborted()
  if (header[0] === 0xff && header[1] === 0xd8) {
    // Медиатека iOS может вернуть готовый JPEG под исходным именем HEIC.
    if (!hasHeifNameOrType(file)) return file
    return new File([file], jpegName(file.name), { type: 'image/jpeg', lastModified: file.lastModified })
  }
  const isHeif = hasHeifNameOrType(file) || heifContainer(header)
  return isHeif ? convertHeif(file, signal) : file
}

// Вкладка держит только один декодированный снимок, даже если у неё открыты чат и редактор.
let queue = Promise.resolve()

export function prepareFileForUpload(file: File, signal: AbortSignal) {
  const result = queue.then(() => prepare(file, signal)).catch((error: unknown) => {
    signal.throwIfAborted()
    if (error instanceof FilePreparationError) throw error
    throw new FilePreparationError('Не удалось прочитать файл. Выберите его снова.')
  })
  queue = result.then(() => {}, () => {})
  return result
}
