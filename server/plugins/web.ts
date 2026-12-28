import type { Server } from 'node:http'
import type { Socket } from 'node:net'
import { removeResponseHeader } from 'h3'
import { defineNitroPlugin } from 'nitropack/runtime'
import { pagePolicy } from '../http/page-policy'

const uploadTimeout = 3600_000

export default defineNitroPlugin((nitro) => {
  if (import.meta.dev || import.meta.prerender) return
  // Node обрывает запрос через пять минут. Архиву до 2 ГиБ и файлу с телефона этого мало.
  nitro.hooks.hook('request', ({ node }) => {
    const { server } = node.req.socket as Socket & { server?: Server }
    if (server) server.requestTimeout = uploadTimeout
  })
  nitro.hooks.hook('render:response', (response, { event }) => {
    removeResponseHeader(event, 'x-powered-by')
    const headers = Object.fromEntries(Object.entries(response.headers ?? {}).filter(([name]) => name.toLowerCase() !== 'x-powered-by'))
    if (typeof response.body === 'string') headers['content-security-policy'] = pagePolicy(response.body)
    headers['permissions-policy'] = 'camera=(self), microphone=(self), geolocation=()'
    response.headers = headers
  })
})
