import { defineEventHandler, getRequestURL, setResponseHeader } from 'h3'
import { architecturePage } from '../http/architecture-page'
import { getRuntime } from '../runtime'

const publicFiles = new Set([
  '/manifest.webmanifest', '/push-sw.js', '/noteai.svg', '/apple-touch-icon.png',
  '/icon-192.png', '/icon-512.png', '/maskable-512.png',
])

export default defineEventHandler((event) => {
  const { pathname } = getRequestURL(event)
  if (event.method === 'GET' || event.method === 'HEAD') {
    if (pathname === '/' || /^\/(?:help(?:\/[^/]+)?|roadmap|login)\/?$/.test(pathname)) {
      setResponseHeader(event, 'Cache-Control', 'private, no-store')
      return
    }
    if (publicFiles.has(pathname) || pathname.startsWith('/_nuxt/')) return
    const architecture = architecturePage(event, pathname)
    if (architecture !== undefined) return architecture
  }
  return getRuntime().api.guard(event)
})
