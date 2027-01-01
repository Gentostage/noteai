type Usage = { times: number[], pending: number }

// У реестра один владелец Nitro. Храним только ID недавно активных ключей.
export function agentLimits() {
  const keys = new Map<string, Usage>()
  let cleanup = 0

  return (keyId: string, now = Date.now()) => {
    const cutoff = now - 60_000
    if (now >= cleanup) {
      for (const [id, usage] of keys) {
        if (!usage.pending && (usage.times.at(-1) ?? 0) <= cutoff) keys.delete(id)
      }
      cleanup = now + 60_000
    }
    const usage = keys.get(keyId) ?? { times: [], pending: 0 }
    while (usage.times.length && usage.times[0]! <= cutoff) usage.times.shift()
    if (usage.times.length >= 120) {
      return { wait: Math.ceil((usage.times[0]! - cutoff) / 1000) }
    }
    usage.times.push(now)
    keys.set(keyId, usage)
    // Учитываем и выполняемые вызовы, и ожидающие места в очереди аккаунта.
    if (usage.pending >= 10) return { wait: 1 }
    usage.pending++
    return { release: () => { usage.pending-- } }
  }
}
