const prefix = '#reminder='
const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
const target = new RegExp(`^(${uuid}):(${uuid})$`)

export function takeReminderAddress() {
  const url = new URL(window.location.href)
  if (!url.hash.startsWith(prefix)) return
  const [, accountId, entryId] = target.exec(url.hash.slice(prefix.length)) ?? []
  url.hash = ''
  window.history.replaceState(window.history.state, '', url.href)
  if (accountId && entryId) return { accountId, entryId }
}
