import { readFileSync } from 'node:fs'
import { setResponseHeader, type H3Event } from 'h3'
import { pagePolicy, permissionsPolicy } from './page-policy'

// Для этой страницы сразу отдаём HTML, чтобы схему и примеры можно было читать без JavaScript.
function architectureHtml() {
  return readFileSync('docs/site/architecture.html', 'utf8')
    .replace(/(?:href="[^"]+" )?data-site="([^"]+)"(?: hidden)?/g, 'href="$1"')
    .replace(/(href|src)="([\w.-]+\.(?:css|js|svg|woff2))"/g, '$1="/site/$2"')
}

const assets = new Map([
  ['architecture.css', 'text/css; charset=utf-8'],
  ['architecture.js', 'text/javascript; charset=utf-8'],
  ['navigation.css', 'text/css; charset=utf-8'],
  ['onest-cyrillic.woff2', 'font/woff2'],
  ['onest-latin.woff2', 'font/woff2'],
  ['logo.svg', 'image/svg+xml'],
])
let html: string | undefined
const files = new Map<string, Buffer>()

export function architecturePage(event: H3Event, pathname: string) {
  if (pathname === '/architecture' || pathname === '/architecture/') {
    setResponseHeader(event, 'Cache-Control', 'private, no-store')
    setResponseHeader(event, 'Content-Type', 'text/html; charset=utf-8')
    setResponseHeader(event, 'Content-Security-Policy', pagePolicy(''))
    setResponseHeader(event, 'Permissions-Policy', permissionsPolicy)
    return html ??= architectureHtml()
  }
  if (!pathname.startsWith('/site/')) return
  const name = pathname.slice('/site/'.length)
  const type = assets.get(name)
  if (!type) return
  setResponseHeader(event, 'Cache-Control', 'no-cache')
  setResponseHeader(event, 'Content-Type', type)
  if (!files.has(name)) files.set(name, readFileSync('docs/site/' + name))
  return files.get(name)
}
