import { autocompletion, pickedCompletion, startCompletion, type Completion, type CompletionContext } from '@codemirror/autocomplete'
import { EditorState, StateEffect, StateField, Transaction, type Text } from '@codemirror/state'
import { Decoration, EditorView, tooltips, WidgetType } from '@codemirror/view'
import { parseColumnFormula, parseFormula } from '#shared/formula-text/parse'
import { formulaCompletions, recordHints } from '#shared/formula-text/scope'
import { FormulaTextError, type FormulaDocument, type FormulaHint, type FormulaProblem, type FormulaRange,
  type FormulaRecord, type FormulaScope } from '#shared/formula-text/types'
import { bindFormulaRef, editorFormulaRefs, formulaRefIndex, readFormula } from './editor-formula-refs'

type Search = { collectionId: string, term: string }
type FindRecords = (sectionId: string, search: Search, signal: AbortSignal, offset: number) => Promise<{ records: FormulaRecord[], more: boolean }>
type Page = { doc: Text, pos: number, scope: FormulaScope, rows: FormulaRecord[] }

export const formulaProblem = StateEffect.define<FormulaProblem | undefined>()
export const formulaScope = StateEffect.define<FormulaScope>()

// До выхода из поля валюта остаётся подсказкой. Можно дописывать цифры
// или сразу указать другую валюту, не меняя курсор и историю ввода.
class CurrencyHint extends WidgetType {
  constructor(readonly currency: string) { super() }
  override eq(other: CurrencyHint) { return this.currency === other.currency }

  toDOM(view: EditorView) {
    const hint = document.createElement('span')
    hint.textContent = ' ' + this.currency
    hint.className = 'cm-formula-currency'
    hint.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || view.state.readOnly || view.compositionStarted) return
      event.preventDefault()
      const from = view.posAtDOM(hint)
      view.focus()
      view.dispatch({
        changes: { from, insert: ' ' + this.currency },
        selection: { anchor: from + 1, head: from + 1 + this.currency.length },
        userEvent: 'input.complete',
      })
    })
    return hint
  }
}

function currencyHints(scope: FormulaScope) {
  const sources = StateField.define<FormulaScope>({
    create: () => scope,
    update: (previous, tr) => tr.effects.find(effect => effect.is(formulaScope))?.value ?? previous,
  })
  return [sources, EditorView.decorations.compute(['doc', formulaRefIndex, sources], (state) => {
    const current = state.field(sources)
    const doc = readFormula(state)
    if (!/\d/u.test(doc.text)) return Decoration.none
    const offsets: number[] = []
    try {
      const parse = current.collectionId ? parseColumnFormula : parseFormula
      parse(doc, current, offsets)
    }
    catch (error) {
      if (!(error instanceof FormulaTextError)) throw error
      return Decoration.none
    }
    return Decoration.set(offsets.map(at =>
      Decoration.widget({ widget: new CurrencyHint(current.currency), side: 1 }).range(at)))
  })]
}

const problemMark = StateField.define<FormulaProblem | undefined>({
  create: () => undefined,
  update(prev, tr) {
    const problem = tr.effects.find(effect => effect.is(formulaProblem))
    return problem ? problem.value : tr.docChanged ? undefined : prev
  },
  provide: field => EditorView.decorations.compute([field], (state) => {
    const problem = state.field(field)
    return problem && problem.from >= 0 && problem.from < problem.to && problem.to <= state.doc.length
      ? Decoration.set([Decoration.mark({ class: 'cm-formula-problem' }).range(problem.from, problem.to)])
      : Decoration.none
  }),
})

export function insertFormulaHint(view: EditorView, range: FormulaRange, hint: FormulaHint, completion?: Completion) {
  const { from, to } = range
  if (view.state.readOnly || view.compositionStarted || from < 0 || from > to || to > view.state.doc.length) return
  const { insert, ref, cursor } = hint
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + (cursor ?? insert.length) },
    effects: ref ? bindFormulaRef.of({ ...ref, from, to: from + insert.length }) : [],
    annotations: [Transaction.userEvent.of('input.complete'), ...(completion ? [pickedCompletion.of(completion)] : [])],
    scrollIntoView: true,
  })
  if (!completion) startCompletion(view)
}

function option(hint: FormulaHint): Completion {
  return {
    label: hint.label, detail: hint.detail,
    apply: (view, completion, from, to) => insertFormulaHint(view, { from, to }, hint, completion),
  }
}

function offerHints(items: FormulaHint[], doc: FormulaDocument, { from, to }: FormulaRange) {
  const text = doc.text.slice(from, to)
  const bound = doc.refs.find(ref => ref.from === from && ref.to === to)
  return items.filter((hint, index) => {
    if (hint.ref && items.slice(0, index).some(other => hint.ref?.kind === other.ref?.kind && hint.ref?.id === other.ref?.id)) return false
    if (hint.insert !== text) return true
    return hint.ref && (!bound || bound.kind !== hint.ref.kind || bound.id !== hint.ref.id)
      && items.some(other => other !== hint && other.insert === text && other.ref?.id !== hint.ref?.id)
  })
}

function formulaSource(scope: () => FormulaScope, find: FindRecords) {
  let nextPage: Page | undefined
  return async (ctx: CompletionContext) => {
    if (ctx.state.readOnly || !ctx.state.selection.main.empty || ctx.view?.compositionStarted || !ctx.view?.hasFocus) return null
    const here = scope()
    const doc = readFormula(ctx.state)
    const range = formulaCompletions(doc, ctx.pos, here)
    let items = range.items
    let more: Completion | undefined
    const previous = nextPage?.doc === ctx.state.doc && nextPage.pos === ctx.pos && nextPage.scope === here ? nextPage.rows : []
    nextPage = undefined
    if (range.search) {
      const request = new AbortController()
      ctx.addEventListener('abort', () => request.abort(), { onDocChange: true })
      try {
        const reply = await find(here.sectionId, range.search, request.signal, previous.length)
        if (ctx.aborted || !isCurrent(ctx, here, scope())) return null
        const rows = [...previous, ...reply.records]
        items = [...items, ...recordHints(rows)]
        if (reply.more && reply.records.length) {
          more = {
            label: 'Показать ещё записи',
            apply(view) {
              nextPage = { doc: ctx.state.doc, pos: ctx.pos, scope: here, rows }
              startCompletion(view)
            },
          }
        }
      }
      catch {
        if (ctx.aborted || !isCurrent(ctx, here, scope())) return null
        items = [...items, ...recordHints(previous)]
      }
    }
    const options = offerHints(items, doc, range).map(option)
    if (more) options.push(more)
    return options.length ? { ...range, options, filter: false } : null
  }
}

function isCurrent(ctx: CompletionContext, original: FormulaScope, current: FormulaScope) {
  const { view, state, pos } = ctx
  return view?.hasFocus && !view.compositionStarted && original === current && !view.state.readOnly
    && view.state.doc === state.doc && view.state.selection.main.head === pos
    && view.state.field(formulaRefIndex) === state.field(formulaRefIndex)
}

export function editorFormula(doc: FormulaDocument, scope: () => FormulaScope, find: FindRecords, menu: HTMLElement) {
  return [
    editorFormulaRefs(doc.refs), currencyHints(scope()), problemMark, EditorView.lineWrapping,
    EditorState.phrases.of({ Completions: 'Подсказки' }),
    EditorView.clipboardInputFilter.of(text => text.replace(/[^\S\r\n]*(?:\r\n?|\n)[\s]*/g, ' ')),
    tooltips({ parent: menu, position: 'absolute' }),
    autocompletion({
      override: [formulaSource(scope, find)], icons: false, defaultKeymap: false, activateOnCompletion: () => true,
      activateOnTypingDelay: 100, interactionDelay: 0, maxRenderedOptions: 100,
    }),
  ]
}

export function formulaContentAttributes(id: string, statusId: string, state: EditorState) {
  return {
    id, 'aria-label': 'Формула', 'aria-multiline': 'false', 'aria-describedby': statusId,
    'aria-invalid': state.field(problemMark) ? 'true' : 'false', 'aria-disabled': state.readOnly ? 'true' : 'false',
    tabindex: state.readOnly ? '-1' : '0', lang: 'ru', spellcheck: 'false',
    autocorrect: 'off', autocapitalize: 'off', enterkeyhint: 'done',
  }
}
