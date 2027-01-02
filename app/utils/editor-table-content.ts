import type { EditorView } from '@codemirror/view'
import { unescapeCell } from '#shared/entry-links'
import { tableFile } from './editor-files'
import { atLeast, currentBodyHit, searchOverlaps, searchState } from './editor-find'
import { linkAt } from './editor-links'
import type { EditorCell } from './editor-table'

const release = new WeakMap<HTMLElement, (() => void)[]>()

export function clearCell(element: HTMLElement) {
  for (const destroy of release.get(element) ?? []) destroy()
  release.delete(element)
  element.replaceChildren()
}

// Диапазоны поиска и привязок всегда относятся к исходному Markdown. В момент
// поиска показываем совпадение внутри ячейки, даже если оно в подписи ссылки.
export function showCell(element: HTMLElement, cell: EditorCell, view: EditorView) {
  clearCell(element)
  const { state } = view
  const { doc } = state
  const search = state.field(searchState, false)
  const highlighted = search && searchOverlaps(state, cell.from, cell.to)
  let cursor = cell.from
  const plain = (end: number) => {
    if (cursor >= end) return
    element.append(unescapeCell(doc.sliceString(cursor, end)))
    cursor = end
  }
  const text = (end: number) => {
    if (highlighted) {
      const current = currentBodyHit(search)
      for (let i = atLeast(search.hits, cursor - search.query.length + 1); i < search.hits.length; i++) {
        const hit = search.hits[i]!
        if (hit >= end) break
        if (hit + search.query.length <= cursor) continue
        plain(hit)
        const mark = element.appendChild(document.createElement('mark'))
        mark.className = hit === current ? 'note-match note-match-current' : 'note-match'
        const to = Math.min(end, hit + search.query.length)
        mark.textContent = unescapeCell(doc.sliceString(cursor, to))
        cursor = to
      }
    }
    plain(end)
  }
  cell.node?.cursor().iterate((part) => {
    if (part.name !== 'EntryLink' && part.name !== 'EntryFile') return
    const { from, to } = part
    if (highlighted && searchOverlaps(state, from, to)) return
    if (part.name === 'EntryLink') {
      const link = linkAt(state, from, to, true)
      if (!link) return
      text(from)
      element.append(link.toDOM(view))
    }
    else {
      const widget = tableFile(view, { from, to, name: doc.sliceString(from + 3, to - 2) })
      if (!widget) return
      text(from)
      const block = element.appendChild(widget.toDOM(view))
      const cleanups = release.get(element) ?? []
      cleanups.push(() => widget.destroy(block))
      release.set(element, cleanups)
    }
    cursor = to
  })
  text(cell.to)
}
