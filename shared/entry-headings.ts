import type { SyntaxNode, Tree } from '@lezer/common'
import { entryMarkdown, entryToken, inTableCell } from './entry-links'

export type EntryHeading = { from: number, to: number, level: number, label: string }
type Slice = (from: number, to: number) => string
type LinkLabel = (at: number) => string | undefined
type Replacement = { from: number, to: number, text: string }

const headingType = /^(?:ATX|Setext)Heading([1-6])$/
const hidden = new Set([
  'HeaderMark', 'QuoteMark', 'ListMark', 'TaskMarker', 'EmphasisMark', 'StrikethroughMark', 'HighlightMark',
  'CodeMark', 'CodeInfo', 'HTMLTag', 'HTMLBlock', 'HardBreak', 'HorizontalRule',
])
const withoutHeadings = new Set(['Paragraph', 'Table', 'FencedCode', 'CodeBlock', 'HTMLBlock'])

function replaceMarkup(node: SyntaxNode, slice: Slice, linkLabel?: LinkLabel): Replacement | undefined {
  const { name, from, to } = node
  if (name === 'EntryLink') {
    const token = entryToken(slice(from, to), from, inTableCell(node))
    if (!token) return
    return { from, to, text: token.alias || linkLabel?.(from) || token.title }
  }
  if (name === 'EntryFile') return { from, to, text: slice(from + 3, to - 2) }
  if (name === 'Escape') return { from, to, text: slice(from + 1, to) }
  if (name === 'TableDelimiter') return { from, to, text: ' ' }
  if (name === 'Link' && node.parent?.name === 'Paragraph' && node.parent.from === from
    && node.parent.parent?.name === 'Blockquote' && node.parent.prevSibling?.name === 'QuoteMark' && !node.parent.prevSibling.prevSibling
    && /^\[![\w-]+\]$/u.test(slice(from, to))) return { from, to, text: '' }
  if (name === 'LinkMark') {
    // У ссылки остаётся подпись вместе с вложенным форматированием.
    const end = slice(from, to) === ']' ? node.parent?.to ?? to : to
    return { from, to: end, text: '' }
  }
  if (hidden.has(name)) return { from, to, text: '' }
}

function plain(slice: Slice, changes: readonly Replacement[], from: number, to: number, start = 0) {
  let text = ''
  let cursor = from
  for (let i = start; i < changes.length; i++) {
    const edit = changes[i]!
    if (edit.from >= to) break
    if (edit.to <= from) continue
    if (edit.from > cursor) text += slice(cursor, edit.from)
    if (edit.from >= from && edit.to <= to) text += edit.text
    cursor = Math.min(edit.to, to)
  }
  return text + slice(cursor, to)
}

function scan(tree: Tree, slice: Slice, includeText: boolean, linkLabel?: LinkLabel) {
  const headings: EntryHeading[] = []
  const changes: Replacement[] = []
  let heading: EntryHeading | undefined
  let firstChange = 0
  let appliedThrough = 0
  tree.iterate({
    enter({ name, from, to, node }) {
      const level = headingType.exec(name)?.[1]
      if (level) {
        heading = { from, to, level: Number(level), label: '' }
        firstChange = changes.length
        return
      }
      if (!includeText && !heading) return withoutHeadings.has(name) ? false : undefined
      if (from < appliedThrough) return false
      const edit = replaceMarkup(node, slice, linkLabel)
      if (edit) {
        changes.push(edit)
        appliedThrough = edit.to
        return false
      }
    },
    leave({ name, from, to }) {
      if (!heading || heading.from !== from || heading.to !== to || !headingType.test(name)) return
      heading.label = normalizedLabel(plain(slice, changes, from, to, firstChange)) || 'Без названия'
      headings.push(heading)
      heading = undefined
      if (!includeText) changes.length = 0
    },
  })
  return { headings, changes }
}

function normalizedLabel(text: string) {
  return text.replace(/\s+/gu, ' ').trim()
}

export function collectEntryHeadings(tree: Tree, slice: Slice, linkLabel?: LinkLabel): EntryHeading[] {
  return scan(tree, slice, false, linkLabel).headings
}

// Внешние позиции совпадают с редактором, который использует переносы LF.
export function readEntryHeadings(body: string): EntryHeading[] {
  const text = body.replace(/\r\n?/gu, '\n')
  return collectEntryHeadings(entryMarkdown.parse(text), (from, to) => text.slice(from, to))
}

export function findEntryHeading(headings: readonly EntryHeading[], label: string): EntryHeading | undefined {
  const search = normalizedLabel(label).toLowerCase()
  return headings.find(heading => heading.label.toLowerCase() === search)
}

export function entryTitleFrom(body: string): { title: string, heading?: EntryHeading } {
  const text = body.replace(/\r\n?/gu, '\n')
  const slice: Slice = (from, to) => text.slice(from, to)
  const { headings, changes } = scan(entryMarkdown.parse(text), slice, true)
  const heading = headings[0]
  if (heading && !text.slice(0, heading.from).trim()) return { title: heading.label, heading }
  const firstLine = plain(slice, changes, 0, text.length).split('\n').find(line => line.trim())
  return { title: normalizedLabel(firstLine ?? '') || 'Без названия' }
}

export function entryHeadingPreview(body: string, label?: string): { text: string, heading?: EntryHeading } {
  const text = body.replace(/\r\n?/gu, '\n')
  const slice: Slice = (from, to) => text.slice(from, to)
  const { headings, changes } = scan(entryMarkdown.parse(text), slice, true)
  const heading = label === undefined ? undefined : findEntryHeading(headings, label)
  const from = heading?.from ?? 0
  const end = heading && headings.find(item => item.from > from && item.level <= heading.level)
  const excerpt = plain(slice, changes, from, end?.from ?? text.length)
    .split('\n').map(line => line.trim()).join('\n').trim().split('\n', 8).join('\n')
  return { text: Array.from(excerpt).slice(0, 600).join(''), heading }
}
