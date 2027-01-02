import { history, redo, undo } from '@codemirror/commands'
import { EditorState, Transaction } from '@codemirror/state'
import { expect, test } from 'vitest'
import type { FormulaRef } from '../shared/formula-text/types'
import { bindFormulaRef, editorFormulaRefs, formulaRefs, readFormula } from '../app/utils/editor-formula-refs'

const record: FormulaRef = { from: 6, to: 11, kind: 'record', id: 'кабинет-2' }
const block: FormulaRef = { from: 0, to: 8, kind: 'block', id: 'вход-1' }

test('сдвигает выбранную запись при вставках с обеих сторон и снимает привязку при правке имени', () => {
  let state = EditorState.create({ doc: 'Счета.Офис2.Цена', extensions: editorFormulaRefs([record]) })
  state = state.update({ changes: [{ from: 6, insert: ' ' }, { from: 11, insert: ' ' }] }).state
  expect(readFormula(state)).toEqual({ text: 'Счета. Офис2 .Цена', refs: [{ ...record, from: 7, to: 12 }] })
  state = state.update({ changes: { from: 11, to: 12, insert: '3' } }).state
  expect(readFormula(state)).toEqual({ text: 'Счета. Офис3 .Цена', refs: [] })
})

test('возвращает выбранный ID при отмене правки и повторе выбора другого ID', () => {
  const other = { ...record, id: 'кабинет-3' }
  const text = 'Счета.Офис2.Цена'
  let state = EditorState.create({ doc: text, extensions: [history(), editorFormulaRefs([record])] })
  const dispatch = (tr: Transaction) => { state = tr.state }
  state = state.update({ effects: bindFormulaRef.of(other), userEvent: 'input.complete' }).state
  expect(readFormula(state).refs).toEqual([other])
  expect(undo({ state, dispatch })).toBe(true)
  expect(readFormula(state)).toEqual({ text, refs: [record] })
  expect(redo({ state, dispatch })).toBe(true)
  expect(readFormula(state)).toEqual({ text, refs: [other] })
})

test('частичное выделение расширяется до блока, а частичная замена удаляет блок целиком', () => {
  const text = '[Остаток] + 1'
  const ref = { ...block, to: 9 }
  let state = EditorState.create({ doc: text, extensions: [history(), editorFormulaRefs([ref])] })
  state = state.update({ selection: { anchor: 3, head: 12 } }).state
  expect(state.selection.main.from).toBe(0)
  expect(state.selection.main.to).toBe(12)
  state = state.update({ changes: { from: 2, to: 4, insert: '5' } }).state
  expect(readFormula(state)).toEqual({ text: '5 + 1', refs: [] })
  expect(undo({ state, dispatch: tr => { state = tr.state } })).toBe(true)
  expect(readFormula(state)).toEqual({ text, refs: [ref] })
})

test('синхронизация применяет новый диапазон и точный текст блока, сохраняя положение курсора', () => {
  const previous = '[Расчёт]+1'
  let state = EditorState.create({ doc: previous, extensions: editorFormulaRefs([block]), selection: { anchor: previous.length } })
  state = state.update({
    changes: [{ from: 1, to: 7, insert: 'Итог' }, { from: 8, insert: ' ' }, { from: 9, insert: ' ' }],
    effects: formulaRefs.of([{ ...block, to: 6 }]), filter: false, annotations: Transaction.addToHistory.of(false),
  }).state
  const text = '[Итог] + 1'
  expect(readFormula(state)).toEqual({ text, refs: [{ ...block, to: 6 }] })
  expect(state.selection.main.head).toBe(text.length)
})

test('продолжение имени с края снимает привязку, пробелы и действия вокруг имени её сохраняют', () => {
  const ref = { kind: 'field', id: 'число', from: 7, to: 11 } as const
  let state = EditorState.create({ doc: 'СУММ(Т.Цена)', extensions: [history(), editorFormulaRefs([ref])] })
  const original = readFormula(state)
  state = state.update({ changes: { from: 11, insert: '2' } }).state
  expect(readFormula(state)).toEqual({ text: 'СУММ(Т.Цена2)', refs: [] })
  expect(undo({ state, dispatch: tr => { state = tr.state } })).toBe(true)
  expect(readFormula(state)).toEqual(original)
  state = state.update({ changes: { from: 7, insert: 'Иная ' } }).state
  expect(readFormula(state).refs).toEqual([])
  state = EditorState.create({ doc: 'Цена', extensions: editorFormulaRefs([{ ...ref, from: 0, to: 4 }]) })
  state = state.update({ changes: [{ from: 0, insert: '10 * ' }, { from: 4, insert: ' / 12' }] }).state
  expect(readFormula(state).refs).toEqual([{ ...ref, from: 5, to: 9 }])
})
