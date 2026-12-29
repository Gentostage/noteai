import { defineEventHandler, getRequestURL } from 'h3'
import { getRuntime } from '../runtime'

const publicFiles = new Set([
  '/', '/manifest.webmanifest', '/push-sw.js', '/noteai.svg', '/apple-touch-icon.png',
  '/icon-192.png', '/icon-512.png', '/maskable-512.png',
])

export default defineEventHandler((event) => {
  const { pathname } = getRequestURL(event)
  if ((event.method === 'GET' || event.method === 'HEAD')
    && (publicFiles.has(pathname) || pathname.startsWith('/_nuxt/'))) return
  return getRuntime().api.guard(event)
})
