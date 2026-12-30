import { entryMarkdown } from '../../shared/entry-links'
import type { NotebookDiffPart } from './notebook-diff-preview'

const maxHeadings = 60

function headings(text: string) {
  const result = new Map<number, { to: number, level: number, label: string }>()
  if (!/(?:^|\n) {0,3}[#=-]/.test(text)) return result
  const root = entryMarkdown.parse(text).topNode
  for (let node = root.firstChild; node && result.size < maxHeadings; node = node.nextSibling) {
    const atx = node.name.startsWith('ATXHeading')
    if (!atx && !node.name.startsWith('SetextHeading')) continue
    const markers = node.getChildren('HeaderMark')
    const first = markers[0]
    if (!first) continue
    const last = markers.at(-1)!
    const label = text.slice(atx ? first.to : node.from, atx && first === last ? node.to : last.from).trim()
    if (!label) continue
    const from = node.from === 0 ? 0 : text.lastIndexOf('\n', node.from - 1) + 1
    const to = node.to + (text.startsWith('\r\n', node.to) ? 2 : text[node.to] === '\n' ? 1 : 0)
    result.set(from, { to, level: Number(node.name.at(-1)), label })
  }
  return result
}

export function showNotebookHeadings(text: string, previous: string | undefined, parts: NotebookDiffPart[]) {
  const current = headings(text)
  if (!current.size) return parts
  const before = previous === undefined || previous === text ? current : headings(previous)
  const ranges = current.entries()
  let next = ranges.next()
  let oldOffset = 0
  let newOffset = 0
  const output: NotebookDiffPart[] = []
  for (const part of parts) {
    const partStart = newOffset
    const end = partStart + part.text.length
    let start = partStart
    if (part.kind !== 'removed') {
      while (!next.done && next.value[0] < end) {
        const [from, { to, level, label }] = next.value
        next = ranges.next()
        if (part.kind !== 'same' || from < start || to > end) continue
        const oldFrom = oldOffset + from - partStart
        const old = before.get(oldFrom)
        if (old?.level !== level || old.to - oldFrom !== to - from) continue
        if (from > start) output.push({ kind: 'same', text: text.slice(start, from) })
        output.push({ kind: 'same', text: text.slice(from, to), heading: { level, label } })
        start = to
      }
      newOffset = end
    }
    if (part.kind !== 'added') oldOffset += part.text.length
    if (start === partStart) output.push(part)
    else if (start < end) output.push({ kind: 'same', text: text.slice(start, end) })
  }
  return output
}
