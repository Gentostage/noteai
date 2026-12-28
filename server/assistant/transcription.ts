import { FormData as UndiciFormData } from 'undici'
import { z } from 'zod'
import { transcriptionCost } from './pricing'
import { ModelAccessError, ModelError, type ModelRequestAccess } from './provider'
import { openAIFetch } from './proxy'

type OpenAITranscriptionConfig = {
  apiKey?: string
  model?: string
  proxyUrl?: string
  fetch?: typeof fetch
  requestAccess?: ModelRequestAccess
}

export type Transcriber = {
  model: string
  transcribe(wav: Buffer, signal: AbortSignal, audioMs?: number): Promise<string>
}

const transcriptionResponse = z.object({ text: z.string() })

export function openAITranscriber(config: OpenAITranscriptionConfig): Transcriber {
  const model = config.model?.trim() || 'gpt-transcribe'
  const proxyUrl = config.proxyUrl?.trim()
  // Встроенный fetch и отдельно установленный undici распознают каждый свой FormData.
  const MultipartForm = proxyUrl && !config.fetch ? UndiciFormData : FormData
  let transport: typeof fetch | undefined
  return {
    model,
    async transcribe(wav, signal, audioMs) {
      signal.throwIfAborted()
      const { requestAccess } = config
      const staticKey = config.apiKey?.trim()
      if (!requestAccess && !staticKey) throw new ModelError('Для распознавания речи нужен ключ OpenAI.')
      const cost = audioMs === undefined ? null : transcriptionCost(model, audioMs)
      let access: Awaited<ReturnType<ModelRequestAccess>> | undefined
      let confirmedCost: string | null = null
      try {
        const request = transport ??= openAIFetch(proxyUrl, config.fetch)
        const form = new MultipartForm()
        form.append('model', model)
        form.append('file', new Blob([Buffer.from(wav)], { type: 'audio/wav' }), 'dictation.wav')
        form.append('languages[]', 'ru')
        form.append('languages[]', 'en')
        if (requestAccess) access = await requestAccess({ kind: 'transcription', model, priced: cost !== null, signal })
        signal.throwIfAborted()
        const apiKey = access?.apiKey ?? staticKey
        const response = await request('https://api.openai.com/v1/audio/transcriptions', {
          method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form as FormData,
          redirect: 'error', signal,
        })
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined)
          throw new Error()
        }
        confirmedCost = cost
        const result = transcriptionResponse.parse(await response.json())
        signal.throwIfAborted()
        return result.text
      }
      catch (error) {
        signal.throwIfAborted()
        if (error instanceof ModelAccessError) throw error
        throw new ModelError('Не удалось получить расшифровку OpenAI.')
      }
      finally {
        await access?.finish(confirmedCost)
      }
    },
  }
}
