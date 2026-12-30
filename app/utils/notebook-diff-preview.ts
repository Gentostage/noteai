export type NotebookText = { title: string, body: string }
export type NotebookDiffInput = NotebookText & { previous: NotebookText | null }
export type NotebookDiffPart = {
  kind: 'same' | 'added' | 'removed'
  text: string
  heading?: { level: number, label: string }
}
export type NotebookDiff = { title: NotebookDiffPart[], body: NotebookDiffPart[] }

export function textLines(text: string) {
  return text.match(/\n|[^\n]+\n?/g) ?? []
}

function parts(...entries: NotebookDiffPart[]) {
  return entries.filter(entry => entry.text)
}

export function wholeTextDiff(before: string, after: string): NotebookDiffPart[] {
  if (before === after) return parts({ kind: 'same', text: after })
  return parts({ kind: 'removed', text: before }, { kind: 'added', text: after })
}

export function lineEdgesDiff(before: string, after: string): NotebookDiffPart[] {
  if (before === after) return wholeTextDiff(before, after)
  const oldLines = textLines(before)
  const newLines = textLines(after)
  const shared = Math.min(oldLines.length, newLines.length)
  let first = 0
  while (first < shared && oldLines[first] === newLines[first]) first++
  let tail = 0
  while (tail < shared - first && oldLines.at(-1 - tail) === newLines.at(-1 - tail)) tail++
  return parts(
    { kind: 'same', text: newLines.slice(0, first).join('') },
    { kind: 'removed', text: oldLines.slice(first, oldLines.length - tail).join('') },
    { kind: 'added', text: newLines.slice(first, newLines.length - tail).join('') },
    { kind: 'same', text: newLines.slice(newLines.length - tail).join('') },
  )
}

export function previewNotebookDiff({ title, body, previous }: NotebookDiffInput): NotebookDiff {
  return {
    title: wholeTextDiff(previous?.title ?? title, title),
    body: previous ? lineEdgesDiff(previous.body, body) : wholeTextDiff(body, body),
  }
}
