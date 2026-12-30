import { DocInput } from '@codemirror/language'
import type { Text } from '@codemirror/state'
import type { Parser, SyntaxNode, Tree } from '@lezer/common'
import { highlightTree, tagHighlighter, tags } from '@lezer/highlight'

export function isCodeBlock(name: string) {
  return name === 'FencedCode' || name === 'CodeBlock'
}

export function codeContents(doc: Text, block: SyntaxNode) {
  const fenced = block.name === 'FencedCode'
  const closingFence = fenced ? block.getChildren('CodeMark')[1] : undefined
  const start = fenced ? Math.min(doc.lineAt(block.from).to + 1, doc.length) : block.from
  const end = closingFence ? Math.max(start, doc.lineAt(closingFence.from).from - 1) : block.to
  const parts: string[] = []
  let at = start
  for (const token of block.getChildren('CodeText')) {
    const from = Math.max(start, token.from)
    const to = Math.min(end, token.to)
    if (from >= to) continue
    // CodeText пропускает внешние отступы и маркеры цитат. Пустые строки между
    // фрагментами остаются частью кода, даже если у них нет своего узла.
    parts.push('\n'.repeat(doc.lineAt(from).number - doc.lineAt(at).number), doc.sliceString(from, to))
    at = to
  }
  parts.push('\n'.repeat(doc.lineAt(end).number - doc.lineAt(at).number))
  return parts.join('')
}

const colors = tagHighlighter([
  { tag: [tags.keyword, tags.modifier, tags.atom, tags.bool, tags.null], class: 'md-code-keyword' },
  { tag: [tags.string, tags.regexp, tags.escape], class: 'md-code-string' },
  { tag: tags.comment, class: 'md-code-comment' },
  { tag: tags.number, class: 'md-code-number' },
  { tag: [tags.function(tags.variableName), tags.typeName, tags.propertyName], class: 'md-code-name' },
  { tag: [tags.tagName, tags.attributeName, tags.heading, tags.meta], class: 'md-code-tag' },
  { tag: tags.inserted, class: 'md-code-string' },
  { tag: tags.deleted, class: 'md-code-number' },
])

type CodeSyntax = { tree: Tree, ranges: SyntaxNode[] }

export function codeSyntax(doc: Text, block: SyntaxNode, parser: Pick<Parser, 'parse'>): CodeSyntax | undefined {
  const ranges = block.getChildren('CodeText')
  if (!ranges.length) return undefined
  return { ranges, tree: parser.parse(new DocInput(doc), [], ranges) }
}

export function highlightCode(
  { tree, ranges }: CodeSyntax, from: number, to: number,
  add: (from: number, to: number, css: string) => void,
) {
  const offset = ranges[0]!.from
  const start = Math.max(0, from - offset)
  const end = Math.min(tree.length, to - offset)
  if (end <= start) return
  let index = 0
  highlightTree(tree, colors, (start, end, css) => {
    while (ranges[index] && ranges[index]!.to <= start + offset) index++
    for (let i = index; ranges[i] && ranges[i]!.from < end + offset; i++) {
      const range = ranges[i]!
      add(Math.max(start + offset, range.from), Math.min(end + offset, range.to), css)
    }
  }, start, end)
}
