const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

function validId(id) {
  return typeof id === 'string' && uuid.test(id)
}

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))

self.addEventListener('push', (event) => {
  let payload
  try { payload = event.data?.json() }
  catch { /* Пустой или повреждённый push тоже должен показать уведомление. */ }

  const title = typeof payload?.title === 'string' && payload.title.trim() ? payload.title : 'NoteAI'
  const body = typeof payload?.body === 'string' ? payload.body : 'Откройте NoteAI, чтобы посмотреть напоминания.'
  const tag = typeof payload?.tag === 'string' ? payload.tag : undefined
  const data = validId(payload?.accountId) && validId(payload?.entryId)
    ? { accountId: payload.accountId, entryId: payload.entryId }
    : undefined
  event.waitUntil(self.registration.showNotification(title, { body, tag, data, icon: '/icon-192.png' }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const { accountId, entryId } = event.notification.data ?? {}
  const target = validId(accountId) && validId(entryId) ? `/#reminder=${accountId}:${entryId}` : '/'
  event.waitUntil(self.clients.openWindow(target))
})
