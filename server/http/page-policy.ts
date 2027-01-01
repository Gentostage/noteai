import { createHash } from 'node:crypto'

export const permissionsPolicy = 'camera=(self), microphone=(self), geolocation=()'

// Скрипты страницы создаёт сборка. Разрешаем ровно их, любой другой встроенный код браузер не выполнит.
export function pagePolicy(html: string) {
  const inline = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map(([, code]) => `'sha256-${createHash('sha256').update(code!).digest('base64')}'`)
  return [
    "default-src 'none'", ['script-src', "'self'", ...new Set(inline)].join(' '),
    // Стили во время работы добавляют редактор и графики.
    "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "media-src 'self' blob:", "font-src 'self' data:",
    "connect-src 'self'", "worker-src 'self'", "manifest-src 'self'",
    "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
  ].join('; ')
}
