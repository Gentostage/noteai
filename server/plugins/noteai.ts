import { defineNitroPlugin } from 'nitropack/runtime'
import { getGracefulShutdownConfig } from 'nitropack/runtime/internal/shutdown'
import { getRuntime } from '../runtime'

export default defineNitroPlugin((nitro) => {
  if (import.meta.prerender) return
  // Полный ход модели может занять до пяти минут.
  process.env.NITRO_SHUTDOWN_TIMEOUT ||= '330000'
  const runtime = getRuntime()
  const shutdown = getGracefulShutdownConfig()
  const signals = !import.meta.dev && !shutdown.disabled ? shutdown.signals.filter(Boolean) : []
  // Nitro вызовет close после завершения HTTP-соединений, включая открытые SSE.
  for (const signal of signals) process.on(signal, runtime.beginShutdown)
  nitro.hooks.hook('close', async () => {
    for (const signal of signals) process.off(signal, runtime.beginShutdown)
    await runtime.close()
  })
  void runtime.start()
})
