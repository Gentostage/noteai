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
