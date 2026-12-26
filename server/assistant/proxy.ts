import { fetch as undiciFetch, ProxyAgent } from 'undici'
import { ModelError } from './provider'

/** У диспетчера нет глобальных настроек. Он используется только клиентом OpenAI. */
export function openAIFetch(proxyUrl?: string, transport?: typeof fetch): typeof fetch {
  const uri = proxyUrl?.trim()
  if (!uri) return transport ?? globalThis.fetch
  let dispatcher: ProxyAgent
  try {
    const url = new URL(uri)
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error()
    dispatcher = new ProxyAgent(url.href)
  }
  catch {
    throw new ModelError('Не удалось настроить прокси OpenAI. Проверьте AI_PROXY_URL на сервере.')
  }
  // Встроенный fetch Node может использовать другую версию протокола Dispatcher.
  // Типы итераторов Headers в Node и undici различаются наличием Symbol.dispose.
  const request = transport ?? (undiciFetch as unknown as typeof fetch)
  return (input, init) => {
    const options = { ...init, dispatcher }
    return request(input, options)
  }
}
