import { and, eq, isNull } from 'drizzle-orm'
import { getRequestHeader, type H3Event } from 'h3'
import type { Pool } from 'pg'
import { z } from 'zod'
import { transcriptionCost } from '../assistant/pricing'
import { ModelAccessError, ModelError, type ModelAccessCode } from '../assistant/provider'
import type { Transcriber } from '../assistant/transcription'
import { db } from '../db'
import { chats, sections, transcriptions } from '../db/schema'
import { HttpError } from './errors'

const maxBytes = 25_000_000
const maxSeconds = 300
const uuid = z.uuid().toLowerCase()
const pcmSubtype = Buffer.from('0100000000001000800000aa00389b71', 'hex')
const accessStatus = {
  MODEL_ACCESS_DISABLED: 403,
  MODEL_KEY_REQUIRED: 403,
  MODEL_KEY_UNAVAILABLE: 503,
  MODEL_ACCESS_UNAVAILABLE: 503,
  MODEL_SPEND_LIMIT: 429,
  MODEL_PRICE_UNKNOWN: 503,
} satisfies Record<ModelAccessCode, number>

const tooLarge = () => new HttpError(413, 'BODY_TOO_LARGE', 'Запись больше 25 МБ.')
const invalidAudio = () => new HttpError(
  400, 'INVALID_AUDIO', 'Передайте неповреждённую запись WAV с монофоническим звуком PCM 16 бит до 48 кГц.',
)

function isPcm(wav: Buffer, start: number, size: number) {
  if (size < 16) return false
  const format = wav.readUInt16LE(start)
  if (format === 1) return size === 16 || (size === 18 && wav.readUInt16LE(start + 16) === 0)
  // WAVE_FORMAT_EXTENSIBLE использует отдельный идентификатор подтипа PCM.
  return format === 0xfffe && size >= 40 && wav.readUInt16LE(start + 16) === size - 18
    && wav.readUInt16LE(start + 18) === 16 && wav.subarray(start + 24, start + 40).equals(pcmSubtype)
}

function audioDuration(wav: Buffer) {
  if (wav.length < 44 || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.readUInt32LE(4) !== wav.length - 8
    || wav.toString('latin1', 8, 12) !== 'WAVE') throw invalidAudio()

  let sampleRate = 0
  let sampleBytes = 0
  for (let offset = 12; offset < wav.length;) {
    if (wav.length - offset < 8) throw invalidAudio()
    const type = wav.toString('latin1', offset, offset + 4)
    if (!/^[ -~]{4}$/u.test(type)) throw invalidAudio()
    const size = wav.readUInt32LE(offset + 4)
    const start = offset + 8
    offset = start + size + size % 2
    if (offset > wav.length) throw invalidAudio()

    if (type === 'fmt ') {
      if (sampleRate || !isPcm(wav, start, size)) throw invalidAudio()
      sampleRate = wav.readUInt32LE(start + 4)
      if (wav.readUInt16LE(start + 2) !== 1
        || sampleRate < 1 || sampleRate > 48_000 || wav.readUInt32LE(start + 8) !== sampleRate * 2
        || wav.readUInt16LE(start + 12) !== 2 || wav.readUInt16LE(start + 14) !== 16) throw invalidAudio()
    }
    else if (type === 'data') {
      if (!sampleRate || sampleBytes || size === 0 || size % 2 !== 0) throw invalidAudio()
      sampleBytes = size
    }
  }
  if (!sampleBytes) throw invalidAudio()
  const bytesPerSecond = sampleRate * 2
  if (sampleBytes > bytesPerSecond * maxSeconds) {
    throw new HttpError(413, 'AUDIO_TOO_LONG', 'Запись длится больше 5 минут.')
  }
  // Длительность хранится целыми миллисекундами. Неполную миллисекунду округляем вверх.
  return Math.ceil(sampleBytes * 1000 / bytesPerSecond)
}

async function readAudio(event: H3Event, signal: AbortSignal) {
  const type = getRequestHeader(event, 'content-type')?.split(';')[0]?.trim().toLowerCase()
  if (type !== 'audio/wav') throw new HttpError(415, 'CONTENT_TYPE', 'Передайте запись как audio/wav.')
  if (Number(getRequestHeader(event, 'content-length')) > maxBytes) throw tooLarge()

  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of event.node.req.iterator({ destroyOnReturn: false })) {
      signal.throwIfAborted()
      size += chunk.length
      if (size > maxBytes) throw tooLarge()
      chunks.push(chunk)
    }
  }
  catch (error) {
    signal.throwIfAborted()
    if (error instanceof HttpError) throw error
    throw invalidAudio()
  }
  signal.throwIfAborted()
  return Buffer.concat(chunks, size)
}

function contextOf(event: H3Event) {
  const context = z.object({ draftId: uuid, chatId: uuid.optional(), sectionId: uuid.optional() }).safeParse({
    draftId: getRequestHeader(event, 'X-NoteAI-Draft'),
    chatId: getRequestHeader(event, 'X-NoteAI-Chat'),
    sectionId: getRequestHeader(event, 'X-NoteAI-Section'),
  })
  if (!context.success) throw new HttpError(400, 'VALIDATION', 'Проверьте идентификаторы черновика, чата и раздела.')
  const { draftId, chatId = null, sectionId = null } = context.data
  return { draftId, chatId, sectionId }
}

export function transcriptionRoute(pool: Pool, provider: Transcriber, timeoutMs = 60_000) {
  const database = db(pool)
  return async function transcribe(event: H3Event): Promise<{ text: string }> {
    const { req, res } = event.node
    const connection = new AbortController()
    const interrupted = new HttpError(499, 'TRANSCRIPTION_INTERRUPTED', 'Распознавание прервано.')
    const inputClosed = () => { if (!req.complete) connection.abort(interrupted) }
    const outputClosed = () => { if (!res.writableFinished) connection.abort(interrupted) }
    req.once('close', inputClosed)
    res.once('close', outputClosed)
    try {
      if (req.destroyed) inputClosed()
      if (res.destroyed) outputClosed()
      connection.signal.throwIfAborted()
      const context = contextOf(event)
      const wav = await readAudio(event, connection.signal)
      await event.context.revalidateSession?.()
      const audioMs = audioDuration(wav)
      const { chatId, sectionId } = context
      const id = await database.transaction(async (tx) => {
        if (chatId) {
          const [chat] = await tx.select({ id: chats.id }).from(chats).where(and(
            eq(chats.id, chatId), eq(chats.archived, false), sectionId ? eq(chats.sectionId, sectionId) : isNull(chats.sectionId),
          )).for('share')
          if (!chat) throw new HttpError(404, 'NOT_FOUND', 'Чат не найден или перенесён в архив.')
        }
        if (sectionId) {
          const [section] = await tx.select({ id: sections.id }).from(sections)
            .where(and(eq(sections.id, sectionId), eq(sections.archived, false))).for('share')
          if (!section) throw new HttpError(404, 'NOT_FOUND', 'Раздел не найден или перенесён в архив.')
        }
        connection.signal.throwIfAborted()
        const [request] = await tx.insert(transcriptions).values({ ...context, model: provider.model, audioMs, outcome: 'pending' })
          .returning({ id: transcriptions.id })
        return request!.id
      })

      const deadline = new AbortController()
      const signal = AbortSignal.any([connection.signal, deadline.signal])
      const timeout = setTimeout(() => deadline.abort(
        new HttpError(504, 'TRANSCRIPTION_TIMEOUT', 'Истекло время распознавания. Попробуйте ещё раз.'),
      ), timeoutMs).unref()
      const cancellation = Promise.withResolvers<never>()
      const abort = () => cancellation.reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      let outcome: 'success' | 'error' | 'interrupted' = 'error'
      try {
        signal.throwIfAborted()
        const job = Promise.resolve().then(() => provider.transcribe(wav, signal, audioMs))
        const text = await Promise.race([job, cancellation.promise])
        signal.throwIfAborted()
        outcome = 'success'
        return { text }
      }
      catch (error) {
        if (signal.reason === interrupted) outcome = 'interrupted'
        signal.throwIfAborted()
        if (error instanceof ModelAccessError) throw new HttpError(accessStatus[error.code], error.code, error.message)
        throw new HttpError(502, 'TRANSCRIPTION_FAILED',
          error instanceof ModelError ? error.message : 'Не удалось распознать речь. Попробуйте ещё раз.')
      }
      finally {
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
        const cost = outcome === 'success' ? transcriptionCost(provider.model, audioMs) : null
        await database.update(transcriptions).set({ outcome, cost })
          .where(and(eq(transcriptions.id, id), eq(transcriptions.outcome, 'pending')))
      }
    }
    catch (error) {
      req.resume()
      throw error
    }
    finally {
      req.off('close', inputClosed)
      res.off('close', outputClosed)
    }
  }
}
