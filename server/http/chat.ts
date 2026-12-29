import { getQuery, setResponseStatus, type H3Event } from 'h3'
import type { Chat } from '../assistant/chat'
import { journalPage } from '../assistant/feed'
import { listChats, updateChat } from '../assistant/threads'
import type { Transcriber } from '../assistant/transcription'
import type { ApiContext, ApiRequest } from './api'
import { readJson } from './body'
import { HttpError } from './errors'
import { transcriptionRoute } from './transcription'

export function chatRoutes({ pool, timeZone, checkQuota }: ApiContext, chat: Chat, transcriber: Transcriber) {
  const transcribe = transcriptionRoute(pool, transcriber)

  function checkQueue() {
    if (!chat.isReady()) throw new HttpError(503, 'BUSY', 'Очередь сообщений временно недоступна.')
  }

  async function edit({ event, onCommit }: ApiRequest) {
    const input = await readJson(event)
    if ((input as { archived?: boolean } | null)?.archived !== true) await checkQuota()
    const result = await updateChat(pool, input)
    onCommit({ targets: ['chats'] })
    return result
  }

  async function transcription({ event }: ApiRequest) {
    await checkQuota()
    return transcribe(event)
  }

  async function decidePhoto({ event, windowId }: ApiRequest) {
    const input = await readJson(event)
    if ((input as { decision?: string } | null)?.decision !== 'decline') await checkQuota()
    return chat.decidePhoto(input, windowId)
  }

  async function confirm({ event }: ApiRequest) {
    await checkQuota()
    checkQueue()
    return chat.confirm(await readJson(event))
  }

  async function send({ event, windowId }: ApiRequest) {
    const input = await readJson(event)
    await checkQuota()
    checkQueue()
    const message = await chat.send(input, windowId)
    setResponseStatus(event, message.status === 'processing' ? 202 : 200)
    return message
  }

  return {
    edit, transcription, decidePhoto, confirm, send,
    chats: (event: H3Event) => listChats(pool, getQuery(event)),
    messages: (event: H3Event) => chat.list(getQuery(event)),
    journal: (event: H3Event) => journalPage(pool, getQuery(event), timeZone),
  }
}
