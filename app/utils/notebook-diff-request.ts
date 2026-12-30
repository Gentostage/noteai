import { previewNotebookDiff, type NotebookDiff, type NotebookDiffInput } from './notebook-diff-preview'

export function prepareNotebookDiff(input: NotebookDiffInput, signal: AbortSignal) {
  return new Promise<NotebookDiff | undefined>((resolve) => {
    let worker: Worker | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    function finish(result?: NotebookDiff) {
      worker?.terminate()
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      resolve(result)
    }
    const abort = () => finish()
    const fallback = () => finish(previewNotebookDiff(input))

    if (signal.aborted) return abort()
    try {
      worker = new Worker(new URL('./notebook-diff.worker.ts', import.meta.url), { type: 'module' })
      signal.addEventListener('abort', abort, { once: true })
      worker.onmessage = ({ data }: MessageEvent<NotebookDiff>) => finish(data)
      worker.onerror = fallback
      worker.onmessageerror = fallback
      timer = setTimeout(fallback, 2_000)
      worker.postMessage(input)
    }
    catch {
      fallback()
    }
  })
}
