import { getRequestHeader, type H3Event } from 'h3'
import { HttpError } from './errors'

export async function readJson(event: H3Event, limitKiB = 128) {
  const maxBytes = limitKiB * 1024
  const request = event.node.req
  function tooLarge(): never {
    request.resume()
    throw new HttpError(413, 'BODY_TOO_LARGE', `Запрос превышает ${limitKiB} КиБ.`)
  }
  if (Number(getRequestHeader(event, 'content-length')) > maxBytes) tooLarge()
  if (getRequestHeader(event, 'content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'CONTENT_TYPE', 'Передайте данные как application/json.')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBytes) tooLarge()
    chunks.push(chunk)
  }
  // Сессию могли отозвать, пока запрос передавал тело.
  await event.context.revalidateSession?.()
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  }
  catch {
    throw new HttpError(400, 'INVALID_JSON', 'Проверьте синтаксис JSON.')
  }
}
