import { CompletionContext } from '@codemirror/autocomplete'
import { Language, defineLanguageFacet } from '@codemirror/language'
import { EditorSelection, EditorState } from '@codemirror/state'
import { expect, it } from 'vitest'
import { formatSelection, insertMarkdown, type InlineFormat } from '../app/utils/editor-commands'
import { slashCompletion } from '../app/utils/editor-slash'
import { entryMarkdown } from '../shared/entry-links'

const language = new Language(defineLanguageFacet(), entryMarkdown, [], 'Markdown')

function state(doc: string, anchor = doc.length, head = anchor, readOnly = false) {
  return EditorState.create({ doc, selection: EditorSelection.single(anchor, head), extensions: [language, EditorState.readOnly.of(readOnly)] })
}

function toggle(editor: EditorState, kind: InlineFormat) {
  const edit = formatSelection(editor, kind)
  expect(edit).toBeDefined()
  return editor.update(edit!).state
}

it.each([
  ['bold', '**'], ['italic', '*'], ['strike', '~~'], ['highlight', '=='], ['inlineCode', '`'],
] as const)('оформляет и возвращает каждую выбранную строку для %s, сохраняя маркеры и обратное выделение', (kind, marker) => {
  const text = '- [x] Плотная бумага  \n  2. Мягкая бумага\n\n> ## Размер листа\nХвост'
  const from = text.indexOf('бумага')
  const to = text.indexOf('\nХвост') + 1
  const initial = state(text, to, from)
  const formatted = toggle(initial, kind)
  const wrap = (text: string) => marker + text + marker
  expect(formatted.doc.toString()).toBe(
    `- [x] Плотная ${wrap('бумага')}  \n  2. ${wrap('Мягкая бумага')}\n\n> ## ${wrap('Размер листа')}\nХвост`,
  )
  expect(formatted.selection.main.anchor).toBeGreaterThan(formatted.selection.main.head)
  const restored = toggle(formatted, kind)
  expect(restored.doc.toString()).toBe(text)
  expect(restored.selection.eq(initial.selection)).toBe(true)
})

it('добавляет жирный к обычным фрагментам смешанного выделения, затем снимает его со всех', () => {
  const text = 'Лист **плотный** и синий'
  const initial = state(text, 0, text.length)
  const bold = toggle(initial, 'bold')
  expect(bold.doc.toString()).toBe('**Лист** **плотный** **и синий**')
  expect(toggle(bold, 'bold').doc.toString()).toBe('Лист плотный и синий')
})

it('вкладывает курсив в жирный текст и оставляет жирный после снятия курсива', () => {
  const initial = state('**Материал**', 2, 10)
  const italic = toggle(initial, 'italic')
  expect(italic.doc.toString()).toBe('***Материал***')
  expect(toggle(italic, 'italic').doc.toString()).toBe(initial.doc.toString())
})

it('снимает оформление кода с экранирующей парой и не меняет блок кода', () => {
  const text = 'Файл book.md`'
  const code = toggle(state(text, 0, text.length), 'inlineCode')
  expect(code.doc.toString()).toBe('`` Файл book.md` ``')
  expect(toggle(code, 'inlineCode').doc.toString()).toBe(text)
  const fenced = '```\nкод\n```'
  expect(formatSelection(state(fenced, 0, fenced.length), 'bold')).toBeUndefined()
})

it('не разрывает ссылку, которую выделили частично, и запрещает правки в просмотре', () => {
  const text = 'Смотри [[Опись]]'
  expect(formatSelection(state(text, 9, 13), 'bold')).toBeUndefined()
  expect(formatSelection(state(text, 0, text.length, true), 'bold')).toBeUndefined()
  expect(insertMarkdown(state('', 0, 0, true), 'heading', 0, 0)).toBeUndefined()
})

it('вставляет блок после текста и ставит курсор внутрь блока или ссылки', () => {
  const doc = 'План /код далее'
  const initial = state(doc)
  const fenced = initial.update(insertMarkdown(initial, 'code', 5, 9)!).state
  expect(fenced.doc.toString()).toBe('План \n\n```\n\n```\n\n далее')
  expect(fenced.selection.main.head).toBe(fenced.doc.toString().indexOf('```') + 4)
  const source = state('/ссылка')
  const link = source.update(insertMarkdown(source, 'link', 0, source.doc.length)!).state
  expect(link.doc.toString()).toBe('[[]]')
  expect(link.selection.main.head).toBe(2)
})

it('отделяет линию от абзаца, чтобы разбор не превращал его в заголовок', () => {
  for (const prefix of ['Абзац\n', 'Абзац\n\n']) {
    const source = state(prefix + '/лин')
    const result = source.update(insertMarkdown(source, 'rule', prefix.length, source.doc.length)!).state
    expect(result.doc.toString()).toBe('Абзац\n\n---\n\n')
    expect(entryMarkdown.parse(result.doc.toString()).toString()).toBe('Document(Paragraph,HorizontalRule)')
  }
})

it('вставляет таблицу между абзацами, не захватывая следующую строку', () => {
  const source = state('Перед\n/таб\nПосле')
  const result = source.update(insertMarkdown(source, 'table', 6, 10)!).state
  const tree = entryMarkdown.parse(result.doc.toString())
  expect(tree.topNode.getChildren('Paragraph')).toHaveLength(2)
  expect(tree.topNode.getChild('Table')?.getChildren('TableRow')).toHaveLength(2)
})

const slash = slashCompletion({ note: () => true, pickFiles: () => {}, hasTemplates: () => true, chooseTemplate: () => {} })
const complete = (text: string, pos = text.length, explicit = false, readOnly = false) =>
  slash(new CompletionContext(state(text, pos, pos, readOnly), pos, explicit))

it('ищет вставку по словам и синонимам после пробела и в начале строки', () => {
  const all = complete('/')!.options.map(option => option.label)
  expect(all).toEqual([
    'Заголовок', 'Список', 'Галочка', 'Таблица', 'Картинка или файл', 'Ссылка на запись', 'Выноска', 'Цитата', 'Код', 'Линия', 'Шаблон',
  ])
  expect(complete('Заметка /ФОТ')).toMatchObject({ from: 8, options: [{ label: 'Картинка или файл' }] })
  for (const word of ['дело', 'чек']) expect(complete('/' + word)?.options.map(option => option.label)).toEqual(['Галочка'])
  expect(complete('/неизвестно')).toBeNull()
  expect(complete('/ код')).toBeNull()
})

it.each([
  'https://пример.рф/фото', 'текст/ссылка', '`значение /', '`значение / потом`', '```\n/', '\\/',
  '[[лист /', '[[лист / потом]]', '[лист / потом](https://example.test)', '[лист](внутри /', '[лист](<путь / потом>)',
])('оставляет / обычным текстом в «%s»', (text) => {
  expect(complete(text, text.lastIndexOf('/') + 1)).toBeNull()
})

it('открывает список явно без вставки запроса и показывает шаблон только при готовом действии в заметке', () => {
  expect(complete('Текст', 5, true)?.from).toBe(5)
  expect(complete('/', 1, false, true)).toBeNull()
  for (const options of [
    { note: () => false, hasTemplates: () => true, chooseTemplate: () => {} },
    { note: () => true, hasTemplates: () => false, chooseTemplate: () => {} },
    { note: () => true, hasTemplates: () => true },
  ]) {
    expect(slashCompletion(options)(new CompletionContext(state('/шаб'), 4, false))).toBeNull()
  }
})
