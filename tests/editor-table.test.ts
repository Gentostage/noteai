import { ChangeSet, Text, type ChangeSpec } from '@codemirror/state'
import { expect, it } from 'vitest'
import { entryMarkdown, entryTokens } from '../shared/entry-links'
import { applyEditorChanges } from '../app/utils/editor-changes'
import { editCell, parseTable, type EditorTable } from '../app/utils/editor-table'
import { tableAction, type TableAction } from '../app/utils/editor-table-actions'

const doc = (text: string) => Text.of(text.split('\n'))

function parse(text: string) {
  let result: EditorTable | undefined
  entryMarkdown.parse(text).iterate({ enter({ node }) {
    if (node.name !== 'Table') return
    result ??= parseTable(doc(text), node)
    return false
  } })
  return result
}

function apply(text: string, changes: ChangeSpec) {
  return ChangeSet.of(changes, text.length).apply(doc(text)).toString()
}

function action(text: string, row: number, col: number, kind: TableAction) {
  const result = tableAction(parse(text)!, row, col, kind)!
  return { ...result, text: apply(text, result.changes) }
}

const values = (table: EditorTable | undefined) => table?.rows.map(row => row.map(cell => cell.value))

it('проверяет длину названия после экранирования разделителя только в ячейке', () => {
  const name = 'Л'.repeat(300)
  const cell = (title: string) => `[[${title}\\|метка]]`
  const row = (title: string) => `| Раздел |\n| --- |\n| ${cell(title)} |`
  expect(entryTokens(row(name))).toEqual([{ at: row(name).indexOf('[['), title: name, alias: 'метка' }])
  expect(entryTokens(row(name + 'А'))).toEqual([])
  expect(entryTokens(cell(name))).toEqual([])
  expect(entryTokens(row(''))).toEqual([{ at: row('').indexOf('[['), title: '\\', alias: 'метка' }])
  const limit = row('\\'.repeat(600)).replace('метка', '\\|'.repeat(300))
  expect(entryTokens(limit)).toEqual([{ at: limit.indexOf('[['), title: '\\'.repeat(300), alias: '|'.repeat(300) }])
})

it('пишет изменённую ячейку по координатам LF и сохраняет смешанные переносы строк вокруг неё', () => {
  const raw = '📒 До\r\n\r\n| Заголовок |\n| --- |\r| Слева |\n\nПосле\r\n'
  const text = raw.replace(/\r\n?/g, '\n')
  const change = editCell(parse(text)!, 1, 0, 'Справа')
  const changes = ChangeSet.of(change, text.length)
  expect(applyEditorChanges(raw, changes, '\r\n')).toBe(raw.replace('Слева', 'Справа'))
  const join = ChangeSet.of({ from: 2, to: 3 }, 5)
  expect(applyEditorChanges('а\rб\nв', join, '\r').replace(/\r\n?/g, '\n')).toBe('а\n\nв')
})

it('не разворачивает миллионы пустых ячеек коротких строк', () => {
  const huge = 'A|'.repeat(200) + '\n' + '---|'.repeat(200) + '\n|x|'.repeat(200)
  expect(parse(huge)).toBeUndefined()
})

it('разбирает таблицу без крайних черт с пустыми и недостающими ячейками, с выравниванием', () => {
  const text = 'Лист |  | Материал\n:--- | :----: | --:\nПервый | Картон\n| | Пусто | |'
  const table = parse(text)!
  expect(table.align).toEqual(['left', 'center', 'right'])
  expect(values(table)).toEqual([
    ['Лист', '', 'Материал'], ['Первый', 'Картон', ''], ['', 'Пусто', ''],
  ])
  expect(table.rows[0]![0]!.node?.name).toBe('TableCell')
  expect(table.rows[0]![1]!.node).toBeUndefined()
  expect(table.rows[1]![2]).toEqual({ from: text.lastIndexOf('\n'), to: text.lastIndexOf('\n'), value: '' })
})

it('оставляет разметку при лишней ячейке и не путает чётное число черт с экранированным разделителем', () => {
  const extra = '| Лист | Материал |\n|---|---|\n| 1 | Картон | Образец |'
  expect(parse(extra)).toBeUndefined()
  const text = ['A|B|C', '---|---|---', String.raw`а\|б|в\\|г`].join('\n')
  expect(values(parse(text))?.[1]).toEqual(['а|б', String.raw`в\\`, 'г'])
})

it('меняет только текст в ячейке, кодирует чётность черт и заменяет переносы пробелами', () => {
  const text = 'До\n\n|  A \t|  B  |\n| :--- | --: |\n| старый \t|  сосед  |\n\nПосле'
  const typed = '[[Имя|Подпись]]\r\nа\\|б'
  const table = parse(text)!
  const changes = editCell(table, 1, 0, typed)
  const encoded = String.raw`[[Имя\|Подпись]] а\\\|б`
  expect(changes).toEqual({ from: text.indexOf('старый'), to: text.indexOf('старый') + 'старый'.length, insert: encoded })
  const changed = apply(text, changes)
  expect(changed).toBe(text.replace('старый', encoded))
  expect(values(parse(changed))?.[1]).toEqual([typed.replace('\r\n', ' '), 'сосед'])
  expect(editCell(parse(changed)!, 1, 0, typed)).toEqual([])
})

it('не экранирует разделитель обратной чертой в конце введённого значения', () => {
  const text = '|A|B|\n|---|---|\n|x|y|'
  const typed = 'Схема\\'
  const changed = apply(text, editCell(parse(text)!, 1, 0, typed))
  expect(changed).toBe('|A|B|\n|---|---|\n|' + typed + ' |y|')
  expect(values(parse(changed))?.[1]).toEqual([typed, 'y'])
})

it('сохраняет крайние ячейки без внешних черт при очистке и вводе маркеров блока', () => {
  const text = 'A| B\n---|---\nx| y'
  const table = parse(text)!
  for (const [row, col, typed] of [[0, 0, ''], [0, 1, ''], [1, 0, '> Цитата'], [1, 0, '# Заголовок'], [1, 0, '- Список']] as const) {
    const changed = apply(text, editCell(table, row, col, typed))
    expect(values(parse(changed))?.[row]?.[col]).toBe(typed)
    expect(values(parse(changed))?.[row]?.[1 - col]).toBe(table.rows[row]![1 - col]!.value)
  }
  const markup = text.replace('x| y', 'x| # Заголовок')
  expect(values(parse(action(markup, 1, 1, 'moveLeft').text))?.[1]).toEqual(['# Заголовок', 'x'])
})

it('материализует виртуальные ячейки в коротких строках с краями и без них, включая конец документа', () => {
  const top = '|A|B|C|\n|---|---|---|\n'
  for (const [row, expected] of [['|x|', '|x|  | z |'], ['x|y', 'x|y | z |'], ['|', '|  |  | z |']]) {
    const text = top + row
    const changed = apply(text, editCell(parse(text)!, 1, 2, 'z'))
    expect(changed).toBe(top + expected)
    expect(values(parse(changed))?.[1]?.[2]).toBe('z')
  }
})

it('добавляет строки возле заголовка и в конце, двигает только строки тела и оставляет вложенную таблицу в цитате', () => {
  const text = '> |A|B|\n> |---|---|\n> |Коротко|1|\n> |[[Лист]]|2|'
  const below = action(text, 0, 0, 'below')
  expect(below.text).toBe(text.replace('> |Коротко', '> |  |  |\n> |Коротко'))
  expect(below.row).toBe(1)
  expect(action(text, 2, 1, 'below').text).toBe(text + '\n> |  |  |')
  expect(action(text, 2, 0, 'above').text).toBe(text.replace('> |[[Лист]]', '> |  |  |\n> |[[Лист]]'))
  const moved = action(text, 2, 1, 'up')
  expect(moved.text).toBe('> |A|B|\n> |---|---|\n> |[[Лист]]|2|\n> |Коротко|1|')
  expect(moved.moves).toContainEqual({ from: text.indexOf('|[[Лист]]'), to: text.length, target: text.indexOf('|Коротко') })
  expect(values(parse(action(moved.text, 1, 1, 'deleteRow').text))).toEqual([['A', 'B'], ['Коротко', '1']])
  for (const kind of ['above', 'up', 'down', 'deleteRow'] as const) expect(tableAction(parse(text)!, 0, 0, kind)).toBeUndefined()
  expect(tableAction(parse(text)!, 1, 0, 'up')).toBeUndefined()
})

it('вставляет и переставляет столбцы вместе с выравниванием и сообщает новые позиции всех перенесённых ячеек', () => {
  const text = 'A  | B |C\n:---|:--:|--:\n [[Один]] |[[Два]]  | [[Три]]'
  const inserted = action(text, 1, 1, 'left')
  expect(values(parse(inserted.text))).toEqual([['A', '', 'B', 'C'], ['[[Один]]', '', '[[Два]]', '[[Три]]']])
  expect(parse(inserted.text)?.align).toEqual(['left', null, 'center', 'right'])
  expect(values(parse(action(text, 1, 2, 'right').text))?.[1]).toEqual(['[[Один]]', '[[Два]]', '[[Три]]', ''])

  const moved = action(text, 1, 1, 'moveLeft')
  expect(moved.text).toBe(' B |A  |C\n:--:|:---|--:\n [[Два]]  |[[Один]] | [[Три]]')
  expect(moved.col).toBe(0)
  expect(parse(moved.text)?.align).toEqual(['center', 'left', 'right'])
  for (const label of ['Один', 'Два', 'Три']) {
    const from = text.indexOf(`[[${label}]]`)
    const move = moved.moves?.find(move => move.from <= from && from < move.to)
    expect(move && move.target + from - move.from).toBe(moved.text.indexOf(`[[${label}]]`))
  }
})

it('сохраняет рваные строки при переносе столбцов, меняет только нужный разделитель при выравнивании', () => {
  const text = '|A| B|C |\n|:-----:|  --: |---|\n|x|'
  expect(action(text, 1, 0, 'alignRight').text).toBe(text.replace(':-----:', '-----:'))
  expect(action(text, 1, 1, 'alignLeft').text).toBe(text.replace('  --: ', '  :-- '))
  const moved = action(text, 1, 0, 'moveRight')
  expect(values(parse(moved.text))).toEqual([['B', 'A', 'C'], ['', 'x', '']])
  expect(parse(moved.text)?.align).toEqual(['right', 'center', null])
})

it('после удаления столбца без крайних черт одноколоночная таблица остаётся таблицей', () => {
  const text = 'До\n\nA |B\n---|---\nx |z\n|один|\n\nДальше'
  const result = action(text, 1, 0, 'deleteColumn')
  expect(values(parse(result.text))).toEqual([['B'], ['z'], ['']])
  expect(tableAction(parse(result.text)!, 0, 0, 'deleteColumn')).toBeUndefined()
  expect(action(result.text, 0, 0, 'deleteTable').text).toBe('До\n\n\n\nДальше')
})
