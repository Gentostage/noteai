import { GFM, parser } from '@lezer/markdown'

export type EntryToken = { at: number, title: string, alias?: string }

const wiki = /^\[\[([^[\]|\r\n]{1,300})(?:\|([^[\]\r\n]{1,300}))?\]\]/

// Один синтаксис в редакторе и при сохранении. Lezer сам обрабатывает
// экранирование, inline-код, блоки кода и разметку внутри списков.
export const entryMarkdown = parser.configure([GFM, {
  defineNodes: ['EntryLink'],
  parseInline: [{
    name: 'EntryLink', before: 'Link',
    parse(cx, char, at) {
      if (char !== 91 || cx.char(at + 1) !== 91) return -1
      const match = wiki.exec(cx.slice(at, Math.min(at + 605, cx.end)))
      if (!match?.[1]?.trim()) return -1
      return cx.addElement(cx.elt('EntryLink', at, at + match[0].length))
    },
  }],
}])

export function entryToken(raw: string, at: number): EntryToken {
  const match = wiki.exec(raw)!
  return { at, title: match[1]!.trim(), alias: match[2]?.trim() || undefined }
}

// Позиции совпадают с CodeMirror независимо от исходного вида перевода строк.
export function entryTokens(body: string) {
  const tokens: EntryToken[] = []
  if (!body.includes('[[')) return tokens
  const text = body.replace(/\r\n?/g, '\n')
  entryMarkdown.parse(text).iterate({
    enter({ name, from, to }) {
      if (name === 'EntryLink') tokens.push(entryToken(text.slice(from, to), from))
    },
  })
  return tokens
}

const lineMarkup = new Set([
  'HeaderMark', 'QuoteMark', 'ListMark', 'TaskMarker', 'EmphasisMark', 'StrikethroughMark',
  'CodeMark', 'LinkTitle', 'LinkLabel', 'HTMLTag', 'HardBreak',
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
          const token = entryToken(text.slice(from, to), from)
          replacement = token.alias || token.title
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
