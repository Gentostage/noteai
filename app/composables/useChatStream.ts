export type ChatStreamEvent =
  | { type: 'message', event: MessageEvent<string>, isCurrent: () => boolean }
  | { type: 'disconnect' }
  | { type: 'error' }

export function useChatStream(url: string, eventTypes: readonly string[], onEvent: (event: ChatStreamEvent) => void) {
  const connected = ref(false)
  let alive = true
  let stream: EventSource | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined

  function disconnect() {
    clearTimeout(reconnectTimer)
    clearTimeout(heartbeatTimer)
    onEvent({ type: 'disconnect' })
    stream?.close()
    stream = undefined
    connected.value = false
  }

  function connect() {
    disconnect()
    if (!alive || !navigator.onLine || document.hidden) return
    const source = new EventSource(url, { withCredentials: true })
    stream = source
    const isCurrent = () => source === stream
    function heartbeat() {
      if (!isCurrent()) return
      clearTimeout(heartbeatTimer)
      // После сна ОС соединение иногда остаётся формально открытым.
      heartbeatTimer = setTimeout(connect, 45_000)
    }
    heartbeat()
    source.addEventListener('heartbeat', heartbeat)
    for (const type of eventTypes) {
      source.addEventListener(type, (event) => {
        onEvent({ type: 'message', event: event as MessageEvent<string>, isCurrent })
      })
    }
    source.onerror = () => {
      if (!isCurrent()) return
      disconnect()
      if (!navigator.onLine || document.hidden) return
      // Обычное чтение обнаружит истечение сессии, EventSource не отдаёт HTTP-статус.
      onEvent({ type: 'error' })
      reconnectTimer = setTimeout(connect, 2000)
    }
  }

  function resume() {
    // При возврате ready обновит пропущенные части чата.
    if (document.hidden) disconnect()
    else connect()
  }
  function restore(event: PageTransitionEvent) { if (event.persisted) connect() }
  onMounted(() => {
    window.addEventListener('online', connect)
    window.addEventListener('offline', disconnect)
    window.addEventListener('pageshow', restore)
    window.addEventListener('pagehide', disconnect)
    document.addEventListener('visibilitychange', resume)
    connect()
  })
  onBeforeUnmount(() => {
    window.removeEventListener('online', connect)
    window.removeEventListener('offline', disconnect)
    window.removeEventListener('pageshow', restore)
    window.removeEventListener('pagehide', disconnect)
    document.removeEventListener('visibilitychange', resume)
    disconnect()
    alive = false
  })

  return { connected, disconnect }
}
