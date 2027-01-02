import { invertedEffects } from '@codemirror/commands'
import { EditorSelection, EditorState, StateEffect, StateField, type ChangeDesc, type Transaction } from '@codemirror/state'
import { Decoration, EditorView } from '@codemirror/view'
import { nameDelimiter } from '../../shared/formula-text/names'
import type { FormulaDocument, FormulaRange, FormulaRef } from '../../shared/formula-text/types'
import { editorChanges } from './editor-changes'

export const formulaRefs = StateEffect.define<FormulaRef[]>()
export const bindFormulaRef = StateEffect.define<FormulaRef>({ map: mapRef })

function overlaps({ from, to }: FormulaRange, start: number, end: number) {
  return start < to && end > from
}

function touchesInside(changes: ChangeDesc, range: FormulaRange) {
  let touched = false
  changes.iterChangedRanges((from, to) => { if (overlaps(range, from, to)) touched = true }, true)
  return touched
}

function mapRef(ref: FormulaRef, changes: ChangeDesc) {
  if (touchesInside(changes, ref)) return undefined
  return { ...ref, from: changes.mapPos(ref.from, 1), to: changes.mapPos(ref.to, -1) }
}

// Вставка на границе диапазона может продолжить имя, например Цена → Цена2.
// Скобки сами ограничивают имя. Пробелы рядом со знаком действия оставляют ID.
function intactName(text: string, ref: FormulaRef) {
  if (ref.kind === 'block' || text[ref.from] === '[') return true
  const left = text.slice(0, ref.from).trimEnd().at(-1)
  const right = text.slice(ref.to).trimStart()[0]
  return (!left || nameDelimiter.test(left)) && (!right || nameDelimiter.test(right))
}

function sameRef(first: FormulaRef, second: FormulaRef) {
  return first.from === second.from && first.to === second.to && first.kind === second.kind && first.id === second.id
}

export function sameFormulaRefs(first: readonly FormulaRef[], second: readonly FormulaRef[]) {
  return first.length === second.length && first.every(ref => second.some(candidate => sameRef(ref, candidate)))
}

type HistoryRefs = { text: string, refs: FormulaRef[] }
const rewind = StateEffect.define<{ add: HistoryRefs, remove: HistoryRefs }>()

export const formulaRefIndex = StateField.define<readonly FormulaRef[]>({
  create: () => [],
  update(prev, tr) {
    const external = tr.effects.find(effect => effect.is(formulaRefs))
    if (external) return external.value
    if (!tr.docChanged && !tr.effects.some(effect => effect.is(bindFormulaRef) || effect.is(rewind))) return prev
    let next = [...prev]
    if (tr.docChanged) {
      const text = tr.newDoc.toString()
      next = next.flatMap((ref) => {
        const mapped = mapRef(ref, tr.changes)
        return mapped && intactName(text, mapped) ? [mapped] : []
      })
    }
    for (const effect of tr.effects) {
      if (effect.is(bindFormulaRef)) {
        const { from, to } = effect.value
        next = next.filter(ref => !overlaps(ref, from, to))
        next.push(effect.value)
      }
      if (effect.is(rewind)) {
        const { add, remove } = effect.value
        const removals = matchRefs(remove, tr)
        next = next.filter(ref => !removals.some(candidate => sameRef(ref, candidate)))
        for (const ref of matchRefs(add, tr)) {
          if (!next.some(candidate => overlaps(candidate, ref.from, ref.to))) next.push(ref)
        }
      }
    }
    return next.sort((a, b) => a.from - b.from)
  },
})

function matchRefs({ text, refs }: HistoryRefs, tr: Transaction) {
  if (!refs.length || text === tr.newDoc.toString()) return refs
  const changes = editorChanges(text, tr.newDoc.toString())
  return refs.map(ref => mapRef(ref, changes)).filter(ref => ref !== undefined)
}

// В истории храним только привязки, изменённые этой правкой.
const refHistory = invertedEffects.of((tr) => {
  const before = tr.startState.field(formulaRefIndex)
  const after = tr.state.field(formulaRefIndex)
  if (before === after) return []
  const add = before.filter((ref) => {
    const mapped = mapRef(ref, tr.changes)
    return !mapped || !after.some(candidate => sameRef(mapped, candidate))
  })
  const inverse = tr.changes.invertedDesc
  const remove = after.filter((ref) => {
    const mapped = mapRef(ref, inverse)
    return mapped && !before.some(candidate => sameRef(mapped, candidate))
  })
  return add.length || remove.length
    ? [rewind.of({ add: { text: tr.startState.doc.toString(), refs: add }, remove: { text: tr.newDoc.toString(), refs: remove } })]
    : []
})

const blocks = StateField.define({
  create: decorations,
  update(prev, tr) {
    return tr.startState.field(formulaRefIndex) === tr.state.field(formulaRefIndex) ? prev : decorations(tr.state)
  },
  provide: field => [EditorView.decorations.from(field), EditorView.atomicRanges.of(view => view.state.field(field))],
})

function decorations(state: EditorState) {
  return Decoration.set(state.field(formulaRefIndex).filter(ref => ref.kind === 'block' && ref.from < ref.to)
    .map(ref => Decoration.mark({ class: 'cm-formula-block', attributes: { title: 'Можно удалить целиком. Изменить можно через чат.' } })
      .range(ref.from, ref.to)), true)
}

// Выделение мышью и правки IME тоже могут пересечь только часть блока.
const wholeBlocks = EditorState.transactionFilter.of((tr) => {
  const refs = tr.startState.field(formulaRefIndex).filter(ref => ref.kind === 'block')
  if (!tr.docChanged) {
    if (!tr.selection || !refs.length) return tr
    const { anchor, head } = tr.selection.main
    const snap = (pos: number, direction: number) => {
      const block = refs.find(ref => ref.from < pos && pos < ref.to)
      if (!block) return pos
      return (direction || (pos - block.from < block.to - pos ? -1 : 1)) < 0 ? block.from : block.to
    }
    const nextAnchor = snap(anchor, anchor - head)
    const nextHead = snap(head, head - anchor)
    return nextAnchor === anchor && nextHead === head
      ? tr
      : [tr, { selection: EditorSelection.single(nextAnchor, nextHead) }]
  }
  const changes: { from: number, to: number }[] = []
  for (const ref of refs) {
    if (!touchesInside(tr.changes, ref)) continue
    tr.changes.iterGaps((start, mapped, length) => {
      const from = Math.max(start, ref.from)
      const to = Math.min(start + length, ref.to)
      if (from < to) changes.push({ from: mapped + from - start, to: mapped + to - start })
    })
  }
  return changes.length ? [tr, { changes, sequential: true }] : tr
})

export function editorFormulaRefs(initial: FormulaRef[]) {
  return [formulaRefIndex.init(() => initial), refHistory, blocks, wholeBlocks]
}

export function readFormula(state: EditorState): FormulaDocument {
  return { text: state.doc.toString(), refs: [...state.field(formulaRefIndex)] }
}
