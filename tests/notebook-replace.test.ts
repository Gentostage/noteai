import { history, undo, undoDepth } from '@codemirror/commands'
import { Compartment, EditorState, Transaction } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { currentBodyHit, replaceSearch, searchFor, searchState, stepSearch } from '../app/utils/editor-find'

function search(doc: string, title: string, query: string) {
  const mode = new Compartment()
  let state = EditorState.create({ doc, extensions: [history(), searchState, mode.of([])] })
  const editor = {
    get state() { return state },
    dispatch(transaction: Transaction) { state = transaction.state },
  }
  editor.dispatch(state.update({ effects: searchFor.of({ query, title }) }))
  return { editor, mode }
}

describe('замена в заметке', () => {
  it('меняет совпадения тела дословно и отменяет их отдельно от предыдущего ввода', () => {
    const body = 'ЁЛКА рядом с еЛка'
    const { editor } = search(body, 'Ёлка у дома', 'елка')
    editor.dispatch(editor.state.update({ changes: { from: body.length, insert: '!' }, userEvent: 'input.type' }))
    const action = replaceSearch(editor, 'Ветка\n$&', true)
    expect(action?.count).toBe(2)
    expect(editor.state.doc.toString()).toBe('Ветка\n$& рядом с Ветка\n$&!')
    expect(editor.state.field(searchState)).toMatchObject({ title: 'Ёлка у дома', titleHits: [0], hits: [] })
    expect(undoDepth(editor.state)).toBe(2)
    expect(action?.undo()).toBe(true)
    expect(editor.state.doc.toString()).toBe(body + '!')
    expect(action?.undo()).toBe(false)
    expect(undo(editor)).toBe(true)
    expect(editor.state.doc.toString()).toBe(body)
  })

  it('заменяет только выбранное совпадение тела и продолжает поиск после вставки', () => {
    const { editor } = search('Ёлка + ЕЛКА', 'Ёлка у дома', 'елка')
    expect(replaceSearch(editor, 'Дерево', false)).toBeUndefined()
    editor.dispatch(editor.state.update({ effects: stepSearch.of(1) }))
    expect(replaceSearch(editor, 'Моя ёлка', false)?.count).toBe(1)
    expect(editor.state.doc.toString()).toBe('Моя ёлка + ЕЛКА')
    expect(currentBodyHit(editor.state.field(searchState))).toBe('Моя ёлка + '.length)
    expect(replaceSearch(editor, '', false)?.count).toBe(1)
    expect(editor.state.doc.toString()).toBe('Моя ёлка + ')
  })

  it('пропускает уже исправленное написание без лишней правки и переходит к следующему', () => {
    const { editor } = search('Каньон и каньон', '', 'каньон')
    expect(replaceSearch(editor, 'Каньон', false)).toBeUndefined()
    expect(undoDepth(editor.state)).toBe(0)
    expect(currentBodyHit(editor.state.field(searchState))).toBe('Каньон и '.length)
    expect(replaceSearch(editor, 'Каньон', false)?.count).toBe(1)
    expect(editor.state.doc.toString()).toBe('Каньон и Каньон')
  })

  it('защищает просмотр и не отменяет набор или внешнее обновление после замены', () => {
    const { editor, mode } = search('Ёлка', '', 'елка')
    const initial = replaceSearch(editor, 'Елка', true)
    editor.dispatch(editor.state.update({ effects: mode.reconfigure(EditorState.readOnly.of(true)) }))
    expect(initial?.undo()).toBe(false)
    expect(replaceSearch(editor, 'Ветка', true)).toBeUndefined()
    expect(editor.state.doc.toString()).toBe('Елка')
    editor.dispatch(editor.state.update({ effects: mode.reconfigure([]) }))
    expect(replaceSearch(editor, 'Елка', true)).toBeUndefined()
    const renewed = replaceSearch(editor, 'Ёлка', true)
    editor.dispatch(editor.state.update({ changes: { from: editor.state.doc.length, insert: ' и сосна' }, userEvent: 'input.type' }))
    expect(renewed?.undo()).toBe(false)
    expect(editor.state.doc.toString()).toBe('Ёлка и сосна')
    expect(undo(editor)).toBe(true)
    expect(editor.state.doc.toString()).toBe('Ёлка')
    const afterTyping = replaceSearch(editor, 'Елка', true)
    editor.dispatch(editor.state.update({
      changes: { from: editor.state.doc.length, insert: ' и берёза' },
      annotations: Transaction.addToHistory.of(false),
    }))
    expect(afterTyping?.undo()).toBe(false)
    expect(editor.state.doc.toString()).toBe('Елка и берёза')
  })
})
