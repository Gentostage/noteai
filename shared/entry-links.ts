import type { SyntaxNode } from '@lezer/common'
import { GFM, parser } from '@lezer/markdown'

export type EntryToken = { at: number, title: string, alias?: string }
export type EntryFile = { from: number, to: number, name: string }

// Внутри ячейки перед вертикальной чертой каждая пара означает одну
// обратную черту, последняя непарная экранирует сам разделитель.
export function unescapeCell(value: string) {
  return value.replace(/(\\+)\|/g, (original, slashes: string) => slashes.length % 2
    ? '\\'.repeat((slashes.length - 1) / 2) + '|'
    : original)
}

// Смещение относительно начала title в UTF-16. Место разделителя запоминаем
// при выборе цели, чтобы переименование не меняло смысл прежних ссылок с #.
export function validHeadingAt(title: string, headingAt: number) {
  return title[headingAt] === '#' && !!title.slice(0, headingAt).trim() && !!title.slice(headingAt + 1).trim()
}

const highlight = { resolve: 'Highlight', mark: 'HighlightMark' }
const wiki = /^\[\[([^[\]|\r\n]{1,300})(?:\|([^[\]\r\n]{1,300}))?\]\]/
const attachment = /^!\[\[([^[\]|/\\\r\n]{1,300}\.[\p{L}\p{N}_+-]{1,32})\]\]/u

// Один синтаксис в редакторе и при сохранении. Lezer сам обрабатывает
// экранирование, inline-код, блоки кода и разметку внутри списков.
export const entryMarkdown = parser.configure([GFM, {
  defineNodes: ['EntryLink', 'EntryFile', 'Highlight', 'HighlightMark'],
  parseInline: [{
    name: 'Highlight',
    parse(cx, char, at) {
      if (char !== 61 || cx.char(at + 1) !== 61 || cx.char(at - 1) === 61 || cx.char(at + 2) === 61) return -1
      const space = (pos: number) => !cx.char(pos) || /\s/.test(String.fromCharCode(cx.char(pos)))
      return cx.addDelimiter(highlight, at, at + 2, !space(at + 2), !space(at - 1))
    },
  }, {
    name: 'EntryFile', before: 'Image',
    parse(cx, char, at) {
      if (char !== 33 || cx.char(at + 1) !== 91 || cx.char(at + 2) !== 91) return -1
      const match = attachment.exec(cx.slice(at, Math.min(at + 671, cx.end)))
      if (!match) return -1
      return cx.addElement(cx.elt('EntryFile', at, at + match[0].length))
    },
  }, {
    name: 'EntryLink', before: 'Link',
    parse(cx, char, at) {
      if (char !== 91 || cx.char(at + 1) !== 91) return -1
      const raw = cx.slice(at, Math.min(at + 1206, cx.end))
      const match = wiki.exec(raw)
      if (match?.[1]?.trim()) return cx.addElement(cx.elt('EntryLink', at, at + match[0].length))
      // Экранирование в ячейке может удвоить длину. Контекст TableCell
      // известен только при обходе готового дерева, его проверит entryToken.
      const end = raw.indexOf(']]') + 2
      if (end < 2 || !raw.slice(0, end).includes('\\|') || !wiki.test(unescapeCell(raw.slice(0, end)))) return -1
      return cx.addElement(cx.elt('EntryLink', at, at + end))
    },
  }],
}])

export function inTableCell(node: SyntaxNode) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name === 'TableCell') return true
  }
  return false
}

export function entryToken(raw: string, at: number, cell = false): EntryToken | undefined {
  let match = wiki.exec(cell ? unescapeCell(raw) : raw)
  // У прежней ссылки [[\|подпись]] само название могло состоять из одной черты.
  if (cell && !match?.[1]?.trim()) match = wiki.exec(raw)
  if (!match?.[1]?.trim()) return
  return { at, title: match[1]!.trim(), alias: match[2]?.trim() || undefined }
}

// Позиции совпадают с CodeMirror независимо от исходного вида перевода строк.
export function entryTokens(body: string) {
  const tokens: EntryToken[] = []
  if (!body.includes('[[')) return tokens
  const text = body.replace(/\r\n?/g, '\n')
  entryMarkdown.parse(text).iterate({
    enter({ name, from, to, node }) {
      if (name !== 'EntryLink') return
      const token = entryToken(text.slice(from, to), from, inTableCell(node))
      if (token) tokens.push(token)
    },
  })
  return tokens
}

// До формата 8 экранирование разделителя в таблицах входило в предел
// длины названия и подписи. Старый индекс содержал только эти позиции.
export function legacyCellLinks(body: string) {
  const text = body.replace(/\r\n?/g, '\n')
  const added: number[] = []
  const indexed = entryTokens(text).filter(({ at }) => {
    if (wiki.test(text.slice(at, at + 605))) return true
    added.push(at)
    return false
  })
  return { indexed, added }
}

export function entryFileTokens(body: string) {
  const files: EntryFile[] = []
  if (!body.includes('![[')) return files
  const text = body.replace(/\r\n?/g, '\n')
  entryMarkdown.parse(text).iterate({
    enter({ name, from, to }) {
      if (name === 'EntryFile') files.push({ from, to, name: text.slice(from + 3, to - 2) })
    },
  })
  return files
}

export function entryPreview(body: string) {
  if (!body.includes('![[')) return body.length <= 180 ? body : Array.from(body).slice(0, 180).join('')
  const text = body.replace(/\r\n?/g, '\n')
  let cursor = 0
  let preview = ''
  for (const { from, to, name } of entryFileTokens(text)) {
    preview += text.slice(cursor, from) + name
    cursor = to
  }
  return Array.from(preview + text.slice(cursor)).slice(0, 180).join('')
}

const lineMarkup = new Set([
  'HeaderMark', 'QuoteMark', 'ListMark', 'TaskMarker', 'EmphasisMark', 'StrikethroughMark',
  'CodeMark', 'HighlightMark', 'LinkTitle', 'LinkLabel', 'HTMLTag', 'HardBreak',
])

// Одна обратная ссылка на источник. Берём первую строку с контекстом
// по сохранённым позициям, даже если раньше в тексте есть строка из одних ссылок.
export function entryLinkExcerpt(body: string, positions: number[]) {
  const text = body.replace(/\r\n?/g, '\n')
  const tree = entryMarkdown.parse(text)
  let end = -1
  for (const at of positions) {
    if (at < end) continue
    const start = text.lastIndexOf('\n', at - 1) + 1
    const newline = text.indexOf('\n', at)
    end = newline < 0 ? text.length : newline
    let cursor = start
    let excerpt = ''
    let hasContext = false
    function appendPlain(until: number) {
      const plain = text.slice(cursor, until)
      excerpt += plain
      if (plain.trim()) hasContext = true
    }
    tree.iterate({
      from: start, to: end,
      enter({ name, from, to, node }) {
        if (from >= end || to <= start) return false
        let replacement = ''
        if (name === 'EntryLink') {
          const token = entryToken(text.slice(from, to), from, inTableCell(node))
          if (!token) return
          replacement = token.alias || token.title
        }
        else if (name === 'EntryFile') {
          replacement = text.slice(from + 3, to - 2)
          hasContext = true
        }
        else if (name === 'Escape') {
          replacement = text.slice(from + 1, to)
          hasContext = true
        }
        else if (name === 'TableDelimiter') replacement = ' '
        else if (name === 'LinkMark') {
          // Квадратные скобки без адреса или ссылки на определение могут быть обычным текстом.
          const parent = node.parent
          if (parent?.name !== 'Autolink' && !parent?.getChild('URL') && !parent?.getChild('LinkLabel')) return
        }
        else if (name === 'URL') {
          if (node.parent?.name !== 'Link' && node.parent?.name !== 'Image') return
        }
        else if (!lineMarkup.has(name)) return
        appendPlain(Math.max(from, start))
        excerpt += replacement
        cursor = Math.min(to, end)
        return false
      },
    })
    appendPlain(end)
    if (hasContext) return excerpt.replace(/\s+/g, ' ').trim()
  }
  return ''
}
