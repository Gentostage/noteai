import { isolateHistory, undo, undoDepth } from '@codemirror/commands'
import { StateEffect, StateField, type EditorState, type Range } from '@codemirror/state'
import { Decoration, EditorView } from '@codemirror/view'

export type NoteMatches = {
  query: string
  title: string
  titleHits: number[]
  hits: number[]
  current: number
}

const empty: NoteMatches = { query: '', title: '', titleHits: [], hits: [], current: 0 }
export const searchFor = StateEffect.define<{ query: string, title: string, start?: number, inTitle?: boolean }>()
export const stepSearch = StateEffect.define<number>()

function fold(text: string) {
  // Позиции нужны в исходных единицах UTF-16. Строчная İ иначе даёт два символа.
  return text.replaceAll('İ', 'I').toLowerCase().replaceAll('ё', 'е')
}

function positions(text: string, needle: string) {
  const source = fold(text)
  const hits = []
  for (let at = source.indexOf(needle); at !== -1; at = source.indexOf(needle, at + needle.length)) hits.push(at)
  return hits
}

export function atLeast(hits: number[], offset: number) {
  let low = 0
  let high = hits.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (hits[mid]! < offset) low = mid + 1
    else high = mid
  }
  return low
}

export const searchState = StateField.define<NoteMatches>({
  create: () => empty,
  update(value, tr) {
    const request = tr.effects.find(effect => effect.is(searchFor))?.value
    const query = request?.query ?? value.query
    if (!query) return empty
    if (request || tr.docChanged) {
      const title = request?.title ?? value.title
      const needle = fold(query)
      const titleHits = positions(title, needle)
      const hits = positions(tr.newDoc.toString(), needle)
      let current = 0
      if (request?.start !== undefined) {
        current = request.inTitle ? atLeast(titleHits, request.start) : titleHits.length + atLeast(hits, request.start)
      }
      else if (query === value.query) {
        const from = value.hits[value.current - value.titleHits.length]
        current = from === undefined ? value.current : titleHits.length + atLeast(hits, tr.changes.mapPos(from, 1))
      }
      return { title, titleHits, query, hits, current: current < titleHits.length + hits.length ? current : 0 }
    }
    const step = tr.effects.find(effect => effect.is(stepSearch))?.value
    const total = value.titleHits.length + value.hits.length
    return step && total ? { ...value, current: (value.current + total + step) % total } : value
  },
})

export function currentBodyHit(matches: NoteMatches) {
  return matches.hits[matches.current - matches.titleHits.length]
}

export function replaceSearch(editor: Parameters<typeof undo>[0], replacement: string, all: boolean) {
  const { state } = editor
  if (state.readOnly) return
  const matches = state.field(searchState)
  const current = currentBodyHit(matches)
  const starts = all ? matches.hits : current === undefined ? [] : [current]
  const insert = state.toText(replacement)
  const ranges = starts.flatMap((from) => {
    const to = from + matches.query.length
    return state.doc.slice(from, to).eq(insert) ? [] : [{ from, to, insert }]
  })
  if (!ranges.length) {
    if (!all && current !== undefined) editor.dispatch(state.update({ effects: stepSearch.of(1) }))
    return
  }
  const transaction = state.update({
    changes: ranges,
    effects: !all && current !== undefined ? searchFor.of({
      query: matches.query, title: matches.title, start: current + insert.length,
    }) : undefined,
    userEvent: 'input.replace',
    annotations: isolateHistory.of('full'),
  })
  if (!transaction.docChanged) return
  editor.dispatch(transaction)

  const doc = transaction.newDoc
  const depth = undoDepth(editor.state)
  // Тост относится к этой правке, даже когда изменения пришли без записи в историю.
  const canUndo = () => depth > 0 && !editor.state.readOnly && editor.state.doc === doc && undoDepth(editor.state) === depth
  return { count: ranges.length, canUndo, undo: () => canUndo() && undo(editor) }
}

export function searchOverlaps(state: EditorState, from: number, to: number) {
  const search = state.field(searchState, false)
  if (!search?.query) return false
  const at = atLeast(search.hits, from - search.query.length + 1)
  return at < search.hits.length && search.hits[at]! < to
}

const normal = Decoration.mark({ tagName: 'mark', class: 'note-match' })
const active = Decoration.mark({ tagName: 'mark', class: 'note-match note-match-current' })

// Считаем по всему документу. Для длинных заметок создаём декорации только в видимой области.
export const findHighlights = EditorView.decorations.of((view) => {
  const { query, hits, titleHits, current } = view.state.field(searchState)
  if (!hits.length) return Decoration.none
  const ranges: Range<Decoration>[] = []
  for (const { from, to } of view.visibleRanges) {
    if (from === to) continue
    for (let i = atLeast(hits, from - query.length + 1); i < hits.length && hits[i]! < to; i++) {
      const start = hits[i]!
      const mark = i + titleHits.length === current ? active : normal
      ranges.push(mark.range(Math.max(from, start), Math.min(to, start + query.length)))
    }
  }
  return Decoration.set(ranges)
})
