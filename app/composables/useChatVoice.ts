import processorUrl from '~/utils/chat-audio-processor.js?url&no-inline'
import { chatRecordingSeconds, chatSampleLimit, chatSampleRate, chatWav } from '~/utils/chatWav'
import { RequestError } from './useNoteApi'
import type { ChatView } from './useChatAreas'

export type VoiceDraft = {
  status: 'idle' | 'starting' | 'recording' | 'finishing' | 'transcribing'
  draftId?: string
  audio?: Blob
  error: string
}

type Capture = {
  state: ChatView
  context: AudioContext
  stream?: MediaStream
  node?: AudioWorkletNode
  chunks: Int16Array[]
  count: number
  limit?: ReturnType<typeof setTimeout>
  flush?: ReturnType<typeof setTimeout>
  muted?: ReturnType<typeof setTimeout>
  interruption?: string
}

const interrupted = 'Микрофон отключился. Можно распознать записанный звук.'

function microphoneError(error: unknown) {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
      return 'Нет доступа к микрофону. Разрешите его в настройках браузера.'
    }
    if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') return 'Микрофон не найден.'
    if (error.name === 'NotReadableError' || error.name === 'AbortError') return 'Микрофон недоступен. Проверьте подключение и другие приложения.'
  }
  return 'Не удалось начать запись. Проверьте микрофон и повторите попытку.'
}

export function useChatVoice(editDraft: (state: ChatView, text: string) => void, refresh: (state: ChatView) => Promise<void>) {
  const api = useNoteApi()
  const owner = shallowRef<ChatView>()
  const seconds = ref(0)
  const emptyLevels = () => Array<number>(30).fill(0)
  const levels = shallowRef(emptyLevels())
  const requests = new Set<AbortController>()
  let active: Capture | undefined
  let alive = true

  async function transcribe(state: ChatView) {
    const voice = state.voice
    if (!voice.audio || voice.status !== 'idle' || state.archived) return
    const controller = new AbortController()
    requests.add(controller)
    voice.status = 'transcribing'
    voice.error = ''
    voice.draftId ??= newUuid()
    try {
      const { text } = await api<{ text: string }>('/transcriptions', {
        method: 'POST', signal: controller.signal,
        binary: {
          body: voice.audio, contentType: 'audio/wav', headers: {
            'X-NoteAI-Draft': voice.draftId,
            ...(state.chatId && { 'X-NoteAI-Chat': state.chatId }),
            ...(state.sectionId && { 'X-NoteAI-Section': state.sectionId }),
          },
        },
      })
      if (!alive) return
      if (!text.trim()) {
        voice.error = 'В записи не удалось разобрать речь.'
        return
      }
      const separator = !state.draft || /\s$/.test(state.draft) ? '' : ' '
      editDraft(state, state.draft + separator + text.trim())
      voice.audio = undefined
    }
    catch (error) {
      if (alive) voice.error = error instanceof RequestError ? error.message : 'Не удалось распознать запись. Проверьте подключение.'
    }
    finally {
      requests.delete(controller)
      voice.status = 'idle'
      if (alive && state.chatId) void refresh(state)
    }
  }

  function release(capture: Capture) {
    active = undefined
    owner.value = undefined
    clearTimeout(capture.limit)
    clearTimeout(capture.flush)
    clearTimeout(capture.muted)
    capture.context.onstatechange = null
    if (capture.node) {
      capture.node.onprocessorerror = null
      capture.node.port.onmessage = null
      capture.node.port.close()
      capture.node.disconnect()
    }
    capture.stream?.getTracks().forEach(track => track.stop())
    void capture.context.close().catch(() => {})
  }

  function complete(capture: Capture) {
    if (active !== capture) return
    release(capture)
    const { state, count, chunks, interruption } = capture
    state.voice.status = 'idle'
    if (count) state.voice.audio = chatWav(chunks, count)
    if (interruption || !count) {
      state.voice.error = !count && interruption === interrupted ? 'Микрофон отключился во время записи.'
        : interruption ?? 'Запись слишком короткая. Попробуйте ещё раз.'
    }
    else void transcribe(state)
  }

  function stop(state: ChatView, interruption?: string) {
    const capture = active
    if (!capture || capture.state !== state || state.voice.status === 'finishing') return
    capture.interruption = interruption
    state.voice.status = 'finishing'
    if (!capture.node) return complete(capture)
    capture.node.port.postMessage('stop')
    // При отключении устройства поток обработки может остановиться до ответа.
    capture.flush = setTimeout(() => complete(capture), 500)
  }

  async function start(state: ChatView) {
    if (active || state.archived || state.voice.status !== 'idle' || state.voice.audio) return
    const voice = state.voice
    voice.error = ''
    if (!window.isSecureContext) {
      voice.error = 'Для микрофона откройте приложение по HTTPS или на localhost.'
      return
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === 'undefined' || typeof AudioContext === 'undefined') {
      voice.error = 'Этот браузер не поддерживает запись с микрофона.'
      return
    }

    let capture: Capture | undefined
    try {
      const context = new AudioContext()
      const recording: Capture = { state, context, chunks: [], count: 0 }
      active = capture = recording
      owner.value = state
      levels.value = emptyLevels()
      seconds.value = 0
      voice.status = 'starting'
      const module = context.audioWorklet?.addModule(processorUrl)
      if (!module) throw new Error('AudioWorklet недоступен')
      const getStream = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } }).then((stream) => {
        if (active === recording) recording.stream = stream
        else stream.getTracks().forEach(track => track.stop())
        return stream
      })
      const [stream] = await Promise.all([getStream, context.resume(), module])
      if (active !== recording) return
      if (!stream.getAudioTracks().some(track => track.readyState === 'live')) throw new DOMException('Микрофон отключился.', 'NotReadableError')
      const source = context.createMediaStreamSource(stream)
      const node = new AudioWorkletNode(context, 'noteai-chat-audio', {
        channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1],
        processorOptions: { outputRate: chatSampleRate, sampleLimit: chatSampleLimit },
      })
      recording.node = node
      node.port.onmessage = ({ data }: MessageEvent<{ samples: Int16Array, level: number, done: boolean }>) => {
        if (active !== recording) return
        if (data.samples.length) {
          recording.chunks.push(data.samples)
          recording.count += data.samples.length
          levels.value = [...levels.value.slice(1), data.level]
          seconds.value = Math.floor(recording.count / chatSampleRate)
        }
        if (data.done) complete(recording)
      }
      node.onprocessorerror = () => stop(state, interrupted)
      context.onstatechange = () => { if (context.state !== 'running') stop(state, interrupted) }
      for (const track of stream.getAudioTracks()) {
        const ended = () => { if (active === recording) stop(state, interrupted) }
        track.addEventListener('ended', ended, { once: true })
        track.addEventListener('mute', () => {
          clearTimeout(recording.muted)
          if (active === recording) recording.muted = setTimeout(ended, 1000)
        })
        track.addEventListener('unmute', () => clearTimeout(recording.muted))
      }
      source.connect(node).connect(context.destination)
      voice.status = 'recording'
      recording.limit = setTimeout(() => stop(state), chatRecordingSeconds * 1000)
    }
    catch (error) {
      if (capture && active !== capture) return
      if (capture) release(capture)
      voice.status = 'idle'
      voice.error = microphoneError(error)
    }
  }

  function cancel(state: ChatView) {
    if (!active || active.state !== state) return
    release(active)
    state.voice.status = 'idle'
  }

  function dismiss(state: ChatView) {
    state.voice.audio = undefined
    state.voice.error = ''
  }

  function pagehide() {
    if (!active) return
    active.interruption = 'Запись остановлена при выходе из чата.'
    complete(active)
  }

  onMounted(() => window.addEventListener('pagehide', pagehide))
  onBeforeUnmount(() => {
    alive = false
    window.removeEventListener('pagehide', pagehide)
    if (active) cancel(active.state)
    for (const request of requests) request.abort()
  })

  return { owner, seconds, levels, start, stop, cancel, transcribe, dismiss }
}
