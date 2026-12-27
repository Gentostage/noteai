import type { TimeBoundary } from '#shared/events'

export function timeBoundary(snapshot?: TimeBoundary) {
  if (!snapshot?.nextChangeAt) return Infinity
  const next = Date.parse(snapshot.nextChangeAt)
  const now = snapshot.serverNow ? Date.parse(snapshot.serverNow) : Date.now()
  return next > now ? performance.now() + next - now : Infinity
}

// Представления с серверными данными после сна перечитываются при ready в общем SSE.
// Локальным часам нужен свой пересчёт при возврате на вкладку.
export function useTimeBoundary(refresh: () => void, source: 'local' | 'sse' = 'local') {
  let timer: ReturnType<typeof setTimeout> | undefined
  let resumeTimer: ReturnType<typeof setTimeout> | undefined

  function refreshVisible() {
    if (document.visibilityState !== 'visible') return
    clearTimeout(timer)
    refresh()
  }

  function schedule(deadline = Infinity) {
    clearTimeout(timer)
    if (Number.isFinite(deadline)) timer = setTimeout(refreshVisible, Math.max(0, deadline - performance.now()))
  }

  function resume() {
    clearTimeout(resumeTimer)
    if (document.visibilityState === 'visible') resumeTimer = setTimeout(refreshVisible, 0)
  }

  function restore(event: PageTransitionEvent) {
    if (event.persisted) resume()
  }

  onMounted(() => {
    if (source === 'sse') return
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('focus', resume)
    window.addEventListener('pageshow', restore)
    window.addEventListener('online', resume)
  })
  onBeforeUnmount(() => {
    clearTimeout(timer)
    clearTimeout(resumeTimer)
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('focus', resume)
    window.removeEventListener('pageshow', restore)
    window.removeEventListener('online', resume)
  })

  return schedule
}
