import { ChangeSet, type Text } from '@codemirror/state'
import { entrySourceSlice } from '../../shared/entry-source'

// Перевод строки редактора нужен только для вставленного текста.
export function applyEditorChanges(source: string, changes: ChangeSet, separator: string) {
  if (changes.empty) return source
  const raw = entrySourceSlice(source)
  let result = ''
  let start = 0
  function append(text: string) {
    // После удаления текста два отдельных переноса могут склеиться в один CRLF.
    if (result.endsWith('\r') && text.startsWith('\n')) result += '\r'
    result += text
  }
  changes.iterChanges((from, to, _a, _b, inserted) => {
    append(raw(start, from))
    append(inserted.sliceString(0, undefined, separator))
    start = to
  })
  append(raw(start))
  return result
}

// Ограниченный поиск Майерса сохраняет текст между раздельными правками.
export function editorChanges(doc: Text | string, next: string, anchor?: number): ChangeSet {
  const prev = doc.toString()
  if (prev === next) return ChangeSet.empty(prev.length)
  let start = 0
  let endA = prev.length
  let endB = next.length
  while (start < endA && start < endB && prev[start] === next[start]) start++
  while (endA > start && endB > start && prev[endA - 1] === next[endB - 1]) {
    endA--
    endB--
  }
  function replace() {
    // При больших вставках с обеих сторон один раз делим задачу у каретки.
    // Повторяющийся фрагмент не используем, иначе можно попасть в соседний абзац.
    if (anchor !== undefined && start < anchor && anchor < endA && start < endB) {
      for (const pos of [anchor, anchor - 24, anchor - 12]) {
        if (pos < start || pos + 24 > endA) continue
        const fragment = prev.slice(pos, pos + 24)
        const at = next.indexOf(fragment, start)
        if (at === -1 || at + 24 > endB || next.indexOf(fragment, at + 1) !== -1
          || prev.indexOf(fragment, start) !== pos || prev.indexOf(fragment, pos + 1) !== -1) continue
        const left = editorChanges(prev.slice(0, pos), next.slice(0, at))
        const right = editorChanges(prev.slice(pos), next.slice(at))
        const edits: { from: number, to: number, insert: Text }[] = []
        left.iterChanges((from, to, _c, _d, insert) => edits.push({ from, to, insert }))
        right.iterChanges((a, b, _c, _d, insert) => edits.push({ from: pos + a, to: pos + b, insert }))
        return ChangeSet.of(edits, prev.length)
      }
    }
    return ChangeSet.of({ from: start, to: endA, insert: next.slice(start, endB) }, prev.length)
  }
  if (start === endA || start === endB) return replace()
  const lengthA = endA - start
  const lengthB = endB - start
  if (lengthA < lengthB) {
    const at = next.indexOf(prev.slice(start, endA), start)
    if (at >= start && at + lengthA <= endB) return ChangeSet.of([
      { from: start, insert: next.slice(start, at) },
      { from: endA, insert: next.slice(at + lengthA, endB) },
    ], prev.length)
  }
  if (lengthB < lengthA) {
    const at = prev.indexOf(next.slice(start, endB), start)
    if (at >= start && at + lengthB <= endA) return ChangeSet.of([
      { from: start, to: at },
      { from: at + lengthB, to: endA },
    ], prev.length)
  }
  const limit = 100
  const center = limit + 1
  const diagonal = new Int32Array(2 * center + 1)
  const trace: Int32Array[] = []
  if (Math.abs(lengthA - lengthB) > limit) return replace()
  let budget = 500_000
  for (let distance = 0; distance <= limit; distance++) {
    trace.push(diagonal.slice())
    for (let k = -distance; k <= distance; k += 2) {
      const step = k === -distance || (k < distance && diagonal[center + k - 1]! < diagonal[center + k + 1]!) ? 1 : -1
      let a = diagonal[center + k + step]! + (step === -1 ? 1 : 0)
      let b = a - k
      while (a < lengthA && b < lengthB && prev[start + a] === next[start + b]) {
        if (--budget === 0) return replace()
        a++
        b++
      }
      diagonal[center + k] = a
      if (a < lengthA || b < lengthB) continue
      const edits = []
      for (let d = distance; d > 0; d--) {
        const row = trace[d]!
        const k = a - b
        const insertion = k === -d || (k < d && row[center + k - 1]! < row[center + k + 1]!)
        const lastK = k + (insertion ? 1 : -1)
        const fromA = row[center + lastK]!
        const fromB = fromA - lastK
        edits.push({ from: start + fromA, to: start + fromA + (insertion ? 0 : 1),
          insert: insertion ? next[start + fromB]! : '' })
        a = fromA
        b = fromB
      }
      return ChangeSet.of(edits.reverse(), prev.length)
    }
  }
  return replace()
}
