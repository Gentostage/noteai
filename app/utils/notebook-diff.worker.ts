import { diffNotebook } from './notebook-diff'
import type { NotebookDiffInput } from './notebook-diff-preview'

self.onmessage = ({ data }: MessageEvent<NotebookDiffInput>) => {
  self.postMessage(diffNotebook(data))
}
