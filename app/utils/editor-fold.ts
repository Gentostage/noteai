import { syntaxTreeAvailable } from '@codemirror/language'
import { MapMode, StateEffect, StateField, type EditorState, type Extension, type Range, type TransactionSpec } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view'
import type { EntryHeading } from '../../shared/entry-headings'
import { editorEntryHeadings } from './editor-headings'
import { linkIndex } from './editor-links'

type Section = { at: number, header: number, marker: number, label: string, from: number, to: number }
type Folds = {
  headings: EntryHeading[]
  sections: Map<number, Section>
  closed: ReadonlySet<number>
  controls: DecorationSet
  hidden: DecorationSet
}

const pending: EntryHeading[] = []
const toggleSection = StateEffect.define<number>()
const openSections = StateEffect.define<readonly number[]>()
// Перенос после заголовка остаётся в документе видимой границей строки.
// Иначе Shift+End выделяет и скрытый текст до следующего заголовка.
const hideSection = Decoration.replace({ block: true })

function sectionsFor(state: EditorState, headings: EntryHeading[]) {
  const { doc } = state
  const nextHeadings: EntryHeading[] = []
  const sections: Section[] = []
  for (let i = headings.length - 1; i >= 0; i--) {
    const heading = headings[i]!
    while (nextHeadings.length && nextHeadings.at(-1)!.level > heading.level) nextHeadings.pop()
    const next = nextHeadings.at(-1)
    nextHeadings.push(heading)

    const from = doc.lineAt(heading.to).to
    const to = next ? doc.lineAt(next.from).from - 1 : doc.length
    if (to <= from || !doc.sliceString(from, to).trim()) continue
    const line = doc.lineAt(heading.from)
    sections.push({ at: heading.from, header: line.from, marker: line.to, label: heading.label, from, to })
  }
  return new Map(sections.reverse().map(section => [section.at, section]))
}

function updateButton(button: HTMLElement, closed: boolean) {
  button.setAttribute('aria-label', closed ? 'Развернуть раздел' : 'Свернуть раздел')
  button.setAttribute('aria-expanded', String(!closed))
}

class FoldButton extends WidgetType {
  constructor(readonly at: number, readonly closed: boolean) { super() }

  override eq(other: FoldButton) { return this.at === other.at && this.closed === other.closed }

  override updateDOM(button: HTMLElement, _view: EditorView, previous: FoldButton) {
    if (this.at !== previous.at) return false
    updateButton(button, this.closed)
    return true
  }

  toDOM(view: EditorView) {
    const button = view.dom.ownerDocument.createElement('button')
    button.className = 'md-fold-toggle'
    button.type = 'button'
    updateButton(button, this.closed)
    button.addEventListener('pointerdown', event => event.preventDefault())
    button.addEventListener('click', () => {
      const state = view.state.field(folds)
      const section = state.sections.get(this.at)
      if (!section) return
      const transaction: TransactionSpec = { effects: toggleSection.of(section.at) }
      if (!state.closed.has(section.at) && view.state.selection.ranges.some(range => range.to > section.from && range.from <= section.to)) {
        transaction.selection = { anchor: section.marker }
      }
      view.dispatch(transaction)
    })
    return button
  }
}

function display(headings: EntryHeading[], sections: Map<number, Section>, closed: ReadonlySet<number>): Folds {
  const controls: Range<Decoration>[] = []
  const hidden: Range<Decoration>[] = []
  let hiddenThrough = -1
  for (const section of sections.values()) {
    if (section.at <= hiddenThrough) continue
    const collapsed = closed.has(section.at)
    controls.push(
      Decoration.line({ attributes: { class: 'md-fold-heading', 'aria-label': section.label } }).range(section.header),
      Decoration.widget({ widget: new FoldButton(section.at, collapsed), side: 1 }).range(section.marker),
    )
    if (collapsed) {
      hidden.push(hideSection.range(section.from + 1, section.to))
      hiddenThrough = section.to
    }
  }
  return { headings, sections, closed, controls: Decoration.set(controls, true), hidden: Decoration.set(hidden) }
}

function headingsFor(state: EditorState) {
  // Пока дерево неполное, граница раздела может оказаться за разобранным текстом.
  return syntaxTreeAvailable(state) ? editorEntryHeadings(state, state.field(linkIndex, false)) : pending
}

const folds = StateField.define<Folds>({
  create(state) {
    const headings = headingsFor(state)
    return display(headings, sectionsFor(state, headings), new Set())
  },
  update(value, tr) {
    const headings = headingsFor(tr.state)
    const changes = tr.effects.some(effect => effect.is(toggleSection) || effect.is(openSections))
    if (!tr.docChanged && !changes && headings === value.headings) return value

    const sections = !tr.docChanged && headings === value.headings ? value.sections : sectionsFor(tr.state, headings)
    const closed = new Set<number>()
    for (const at of value.closed) {
      const mapped = tr.changes.mapPos(at, 1, MapMode.TrackAfter)
      if (mapped !== null && (headings === pending || sections.has(mapped))) closed.add(mapped)
    }
    for (const effect of tr.effects) {
      if (effect.is(toggleSection) && sections.has(effect.value)) {
        if (!closed.delete(effect.value)) closed.add(effect.value)
      }
      if (effect.is(openSections)) for (const at of effect.value) closed.delete(at)
    }
    return display(headings, sections, closed)
  },
  provide: field => [
    EditorView.decorations.from(field, state => state.controls),
    EditorView.decorations.from(field, state => state.hidden),
    EditorView.atomicRanges.of(view => view.state.field(field).hidden),
  ],
})

export const editorFold: Extension = folds

export function unfoldAt(view: EditorView, at: number) {
  const state = view.state.field(folds, false)
  if (!state) return
  const open = []
  for (const start of state.closed) {
    const section = state.sections.get(start)
    if (section && at >= section.at && at <= section.to) open.push(start)
  }
  if (open.length) view.dispatch({ effects: openSections.of(open) })
}

export function scrollToHeading(view: EditorView, from: number) {
  unfoldAt(view, from)
  const outer = view.dom.closest<HTMLElement>('[data-entry-scroll]')
  if (!outer) return
  // Для последнего короткого раздела оставляем место снизу только по запросу.
  const top = view.documentTop + view.lineBlockAt(from).top - outer.getBoundingClientRect().top
  const space = parseFloat(outer.style.getPropertyValue('--heading-space')) || 0
  const extra = Math.max(0, space + top + outer.scrollTop + outer.clientHeight - outer.scrollHeight - 8)
  outer.style.setProperty('--heading-space', extra + 'px')
  view.dispatch({ effects: EditorView.scrollIntoView(from, { y: 'start', yMargin: 12 }) })
}
