import { Language, defineLanguageFacet } from '@codemirror/language'
import { EditorState, Text } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'
import { expect, test } from 'vitest'
import { editorCode } from '../app/utils/editor-code'
import { codeLanguage, codeParser } from '../app/utils/editor-code-languages'
import { codeContents, codeSyntax, highlightCode, isCodeBlock } from '../app/utils/editor-code-source'
import { searchFor, searchState } from '../app/utils/editor-find'
import { entryMarkdown } from '../shared/entry-links'

function firstBlock(markdown: string) {
  let block: SyntaxNode | undefined
  entryMarkdown.parse(markdown).iterate({
    enter(part) {
      if (isCodeBlock(part.name)) {
        block ??= part.node
        return false
      }
    },
  })
  expect(block).toBeDefined()
  return { block: block!, doc: Text.of(markdown.split('\n')) }
}

test.each([
  ['~~~bash title\n  echo hello  \n\n~~~', '  echo hello  \n'],
  ['~~~~unknown\n\nx\n~~~~   ', '\nx'],
  ['~~~\nx\n', 'x\n'],
  ['~~~\n~~~', ''],
  ['~~~\n\n\n~~~', '\n'],
  ['    first  \n      second\n\n    third  \n\n', 'first  \n  second\n\nthird  '],
  ['> ~~~js\n>   const x = 1\n> \n>   // code\n> ~~~', '  const x = 1\n\n  // code'],
  ['- ~~~js\n  let x = 1\n  ~~~', 'let x = 1'],
])('извлекает содержимое блока %j', (markdown, expected) => {
  const { block, doc } = firstBlock(markdown)
  expect(codeContents(doc, block)).toBe(expected)
})

test('распознаёт имя языка и псевдонимы, а неизвестные метки пропускает', () => {
  expect(codeLanguage(' JS title="example" ')).toBe('javascript')
  expect(codeLanguage('Py')).toBe('python')
  expect(codeLanguage('postgresql')).toBe('sql')
  for (const info of ['', 'unknown', '../shell', 'constructor', '__proto__']) {
    expect(codeLanguage(info)).toBeUndefined()
  }
})

test.each([
  ['bash', '# hello', 'md-code-comment'],
  ['js', 'const word = "hello"', 'md-code-string'],
  ['ts', 'const count: number = 4', 'md-code-number'],
  ['json', '{"count": 4}', 'md-code-number'],
  ['yml', 'count: 4', 'md-code-number'],
  ['python', '# hello', 'md-code-comment'],
  ['sql', "select 'hello'", 'md-code-string'],
  ['html', '<main class="panel"></main>', 'md-code-tag'],
  ['css', 'a { color: red }', 'md-code-name'],
  ['dockerfile', 'FROM alpine', 'md-code-keyword'],
  ['ini', 'name=hello', 'md-code-string'],
  ['toml', 'name="hello"', 'md-code-string'],
  ['go', 'package main', 'md-code-keyword'],
  ['php', 'echo "hello";', 'md-code-string'],
  ['php', '  <?php echo "hello";', 'md-code-tag'],
])('лениво загружает разметку %s для %j', async (info, source, css) => {
  const { block, doc } = firstBlock('Перед кодом\n\n~~~' + info + '\n' + source + '\n~~~')
  const language = codeLanguage(info)
  expect(language).toBeDefined()
  const load = codeParser(language!)
  expect(codeParser(language!)).toBe(load)
  const parser = await load.ready
  expect(parser).toBeDefined()
  expect(load.parser).toBe(parser)
  const syntax = codeSyntax(doc, block, parser!)
  expect(syntax).toBeDefined()
  const colors: string[] = []
  highlightCode(syntax!, 0, doc.length, (from, to, style) => {
    expect(from).toBeGreaterThanOrEqual(doc.line(4).from)
    expect(to).toBeLessThanOrEqual(doc.line(4).to)
    colors.push(style)
  })
  expect(colors).toContain(css)
})

test('подсвечивает код внутри цитаты по позициям исходного документа', async () => {
  const { block, doc } = firstBlock('> ~~~js\n> /* первой строкой\n> и второй */ const n = 2\n> ~~~')
  const parser = await codeParser('javascript').ready
  const syntax = codeSyntax(doc, block, parser!)
  expect(syntax).toBeDefined()
  const output: Array<{ text: string, css: string }> = []
  highlightCode(syntax!, doc.line(3).from, doc.line(3).to, (from, to, css) => {
    output.push({ text: doc.sliceString(from, to), css })
  })
  expect(output).toEqual([
    { css: 'md-code-comment', text: 'и второй */' },
    { css: 'md-code-keyword', text: 'const' },
    { css: 'md-code-number', text: '2' },
  ])
})

test('показывает маркеры с совпадениями и обновляется при замене текста', () => {
  const markdown = '~~~bash\necho hello\n~~~\n\n    code'
  const language = new Language(defineLanguageFacet(), entryMarkdown)
  let state = EditorState.create({ doc: markdown, extensions: [language, searchState, editorCode] })
  const decorations = () => {
    const hidden: string[] = []
    let buttons = 0
    for (const source of state.facet(EditorView.decorations)) {
      if (typeof source === 'function') continue
      source.between(0, state.doc.length, (from, to, { spec }) => {
        if (spec.widget) buttons++
        if (to > from) hidden.push(state.doc.sliceString(from, to))
      })
    }
    return { hidden, buttons }
  }
  expect(decorations()).toEqual({ hidden: ['~~~bash', '~~~'], buttons: 2 })
  state = state.update({ effects: searchFor.of({ query: 'bash', title: '' }) }).state
  expect(state.doc.toString()).toBe(markdown)
  expect(decorations()).toEqual({ hidden: ['~~~'], buttons: 2 })
  state = state.update({ changes: { from: 3, to: 7, insert: 'unknown' } }).state
  expect(decorations()).toEqual({ hidden: ['~~~unknown', '~~~'], buttons: 2 })
})
