import { open, type FileHandle } from 'node:fs/promises'
import { EngineError } from '../engine/errors'

type Row = Record<string, unknown>
type ManifestPart = { key: string, value: unknown } | { key: string, rows: Row[] }
type ValueKind = 'key' | 'scalar' | 'row'

const blockSize = 64 * 1024
const maxKeyBytes = 64 * 1024
const maxValueBytes = 8 * 1024 ** 2
const maxDepth = 64
const batchBytes = 256 * 1024
const batchRows = 256

const quote = 0x22
const backslash = 0x5c
const objectStart = 0x7b
const objectEnd = 0x7d
const arrayStart = 0x5b
const arrayEnd = 0x5d
const colon = 0x3a
const comma = 0x2c
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function invalid(message = 'Файл noteai.json повреждён или обрезан.'): never {
  throw new EngineError('VALIDATION', message)
}

function whitespace(byte: number) {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

function parseValue(bytes: Buffer): unknown {
  try {
    return JSON.parse(utf8.decode(bytes))
  }
  catch {
    invalid()
  }
}

class ManifestReader {
  private readonly block = Buffer.allocUnsafe(blockSize)
  private offset = 0
  private end = 0

  constructor(private readonly file: FileHandle, readonly signal: AbortSignal) {}

  private async refill() {
    this.signal.throwIfAborted()
    const { bytesRead } = await this.file.read(this.block, 0, this.block.length, null)
    this.signal.throwIfAborted()
    this.offset = 0
    this.end = bytesRead
    return bytesRead > 0
  }

  async peek(): Promise<number | undefined> {
    this.signal.throwIfAborted()
    do {
      while (this.offset < this.end) {
        const byte = this.block[this.offset]!
        if (!whitespace(byte)) return byte
        this.offset++
      }
    } while (await this.refill())
    return undefined
  }

  async take(byte: number) {
    if (await this.peek() !== byte) return false
    this.offset++
    return true
  }

  async require(byte: number) {
    if (!await this.take(byte)) invalid()
  }

  // Границы ищем по байтам. JSON.parse проверяет синтаксис всего элемента,
  // а UTF-8 декодируем только после сборки, включая символы на стыках блоков.
  async value(kind: ValueKind, limit = maxValueBytes) {
    const first = await this.peek()
    if (first === undefined || (kind === 'key' && first !== quote) || (kind === 'row' && first !== objectStart)
      || (kind === 'scalar' && (first === objectStart || first === arrayStart))) invalid()

    const stringValue = first === quote
    const literal = !stringValue && kind === 'scalar'
    const closers: number[] = []
    const parts: Buffer[] = []
    let quoted = false
    let escaped = false
    let complete = false
    let size = 0

    do {
      const start = this.offset
      while (this.offset < this.end && !complete) {
        const byte = this.block[this.offset++]!
        if (quoted) {
          if (escaped) escaped = false
          else if (byte === backslash) escaped = true
          else if (byte === quote) {
            quoted = false
            complete = stringValue
          }
        }
        else if (literal) {
          if (byte === comma || byte === objectEnd || whitespace(byte)) {
            this.offset--
            complete = true
          }
        }
        else if (byte === quote) quoted = true
        else if (byte === objectStart || byte === arrayStart) {
          closers.push(byte === objectStart ? objectEnd : arrayEnd)
          if (closers.length > maxDepth) invalid('Слишком большая вложенность в noteai.json.')
        }
        else if (byte === objectEnd || byte === arrayEnd) {
          if (closers.pop() !== byte) invalid()
          complete = closers.length === 0
        }
      }
      size += this.offset - start
      if (size > limit) invalid('Слишком большой элемент в noteai.json.')
      const part = this.block.subarray(start, this.offset)
      if (complete) {
        const bytes = parts.length ? Buffer.concat([...parts, part], size) : part
        return { value: parseValue(bytes), size }
      }
      parts.push(Buffer.from(part))
    } while (await this.refill())

    invalid()
  }
}

async function* readRows(reader: ManifestReader, key: string): AsyncGenerator<ManifestPart> {
  if (await reader.take(arrayEnd)) {
    yield { key, rows: [] }
    return
  }

  let rows: Row[] = []
  let bytes = 0
  do {
    const { value, size } = await reader.value('row')
    if (rows.length && bytes + size > batchBytes) {
      yield { key, rows }
      reader.signal.throwIfAborted()
      rows = []
      bytes = 0
    }
    rows.push(value as Row)
    bytes += size
    if (rows.length === batchRows || bytes >= batchBytes) {
      yield { key, rows }
      rows = []
      bytes = 0
    }
  } while (await reader.take(comma))

  await reader.require(arrayEnd)
  if (rows.length) yield { key, rows }
}

export async function* readManifest(path: string, signal: AbortSignal): AsyncGenerator<ManifestPart> {
  signal.throwIfAborted()
  const file = await open(path, 'r')
  try {
    const reader = new ManifestReader(file, signal)
    const keys = new Set<string>()
    let keyBytes = 0
    await reader.require(objectStart)
    if (!await reader.take(objectEnd)) {
      do {
        const { value, size } = await reader.value('key', maxKeyBytes - keyBytes)
        const key = value as string
        if (keys.has(key)) invalid('В noteai.json повторяется ключ верхнего уровня.')
        keys.add(key)
        keyBytes += size
        await reader.require(colon)
        if (await reader.take(arrayStart)) yield* readRows(reader, key)
        else yield { key, value: (await reader.value('scalar')).value }
      } while (await reader.take(comma))
      await reader.require(objectEnd)
    }
    if (await reader.peek() !== undefined) invalid()
  }
  finally {
    await file.close()
  }
}
