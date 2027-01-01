import { h } from 'vue'
import type { VNode } from 'vue'
import { helpPath } from '#shared/help'
import type { HelpPageAddress } from '#shared/help'

type OpenPage = (event: MouseEvent, page: HelpPageAddress) => void

const inlineMarker = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|(?<!!)\[([^[\]\n]+)\]\(([a-z0-9]+(?:-[a-z0-9]+)*)\.md\)/g
const listMarker = /^(?:(\d{1,9})\.|-)\s+/

function renderInline(text: string, openPage: OpenPage): (string | VNode)[] {
  const children: (string | VNode)[] = []
  let offset = 0
  for (const match of text.matchAll(inlineMarker)) {
    const [marker, code, bold, label, slug] = match
    if (offset < match.index) children.push(text.slice(offset, match.index))
    if (code !== undefined) children.push(h('code', code))
    else if (bold !== undefined) children.push(h('strong', renderInline(bold, openPage)))
    else if (slug && label) {
      const page: HelpPageAddress = { kind: 'help', slug }
      children.push(h('a', { href: helpPath(page), onClick: (event: MouseEvent) => openPage(event, page) }, label))
    }
    offset = match.index + marker.length
  }
  if (offset < text.length) children.push(text.slice(offset))
  return children
}

export function renderHelpMarkdown(text: string, openPage: OpenPage) {
  const blocks: VNode[] = []
  let paragraph: string[] = []
  let list: { start?: number, items: VNode[] } | undefined

  function flush() {
    if (paragraph.length) {
      blocks.push(h('p', renderInline(paragraph.join(' '), openPage)))
      paragraph = []
    }
    if (list) {
      blocks.push(list.start === undefined ? h('ul', list.items) : h('ol', { start: list.start }, list.items))
      list = undefined
    }
  }

  for (const rawLine of text.split(/\r\n?|\n/)) {
    const line = rawLine.trim()
    if (!line) {
      flush()
      continue
    }
    const item = listMarker.exec(line)
    if (item) {
      const start = item[1] === undefined ? undefined : Number(item[1])
      if (!list || (list.start === undefined) !== (start === undefined)) flush()
      list ??= { start, items: [] }
      list.items.push(h('li', renderInline(line.slice(item[0].length), openPage)))
    }
    else {
      if (list) flush()
      paragraph.push(line)
    }
  }
  flush()
  return h('div', { class: 'help-markdown' }, blocks)
}
