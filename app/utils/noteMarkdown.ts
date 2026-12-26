import { h } from 'vue'
import type { VNode } from 'vue'

const headings = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const
const headingSizes = ['text-xl', 'text-lg', 'text-base', 'text-base', 'text-sm', 'text-sm']
const headingMarker = /^ {0,3}(#{1,6})[ \t]+/
const listMarker = /^ {0,3}(?:(\d{1,9})[.)]|[-+*])[ \t]+/
const taskMarker = /^\[([ xX])\](?:[ \t]+|$)/
// Каждый маркер ограничивает своё содержимое, чтобы незакрытые конструкции не пересканировали строку.
const inlineMarker = /!?\[([^[\]\n]+)\]\(([^()[\]\s]+)\)|\*\*([^*\n]+)\*\*/g

export function notePreviewText(text: string, title?: string) {
  const preview = text.split(/\r?\n/)
    .map(line => line.replace(headingMarker, '').replace(listMarker, '').replace(taskMarker, ''))
    .filter(line => line.trim()).join(' · ').replace(inlineMarker, '$1$3').replace(/\s+/g, ' ').trim()
  return preview === title?.replace(/\s+/g, ' ').trim() ? '' : preview
}

function linkHref(address: string) {
  if (!/^https?:\/\//i.test(address) || address.includes('\\')) return
  try {
    const url = new URL(address)
    if (!url.username && !url.password) return url.href
  }
  catch { /* Некорректный адрес остаётся текстом. */ }
}

function stopLinkClick(event: MouseEvent) {
  event.stopPropagation()
}

function renderInline(text: string): (string | VNode)[] {
  const children: (string | VNode)[] = []
  let offset = 0
  for (const match of text.matchAll(inlineMarker)) {
    const [marker, label, address, bold] = match
    let node: VNode
    if (address !== undefined) {
      if (marker.startsWith('!')) continue
      const href = linkHref(address)
      if (!href) continue
      node = h('a', {
        href,
        target: '_blank',
        rel: 'noopener noreferrer',
        class: 'text-primary underline underline-offset-2',
        onClick: stopLinkClick,
      }, label)
    }
    else {
      node = h('strong', { class: 'font-semibold' }, bold)
    }

    if (offset < match.index) children.push(text.slice(offset, match.index))
    children.push(node)
    offset = match.index + marker.length
  }
  if (offset < text.length) children.push(text.slice(offset))
  return children
}

function renderListItem(text: string) {
  const task = taskMarker.exec(text)
  if (!task) return h('li', { class: 'whitespace-pre-wrap' }, renderInline(text))

  return h('li', { class: 'list-none whitespace-pre-wrap' }, [
    h('input', {
      type: 'checkbox',
      disabled: true,
      checked: task[1] !== ' ',
      'aria-label': 'Отметка выполнения',
      class: 'me-2 size-4 align-[-0.125em] accent-primary',
    }),
    ...renderInline(text.slice(task[0].length)),
  ])
}

export function renderNoteMarkdown(text: string) {
  const blocks: VNode[] = []
  let paragraph: string[] = []
  let list: { start: number | undefined, items: VNode[] } | undefined

  function flush() {
    if (paragraph.length) {
      blocks.push(h('p', { class: 'whitespace-pre-wrap' }, renderInline(paragraph.join('\n'))))
      paragraph = []
    }
    if (list) {
      blocks.push(list.start === undefined
        ? h('ul', { class: 'list-disc space-y-1 ps-5' }, list.items)
        : h('ol', { start: list.start, class: 'list-decimal space-y-1 ps-5' }, list.items))
      list = undefined
    }
  }

  for (const line of text.split(/\r\n?|\n/)) {
    if (!line.trim()) {
      flush()
      continue
    }

    const heading = headingMarker.exec(line)
    if (heading) {
      flush()
      const level = heading[1]!.length - 1
      const content = line.slice(heading[0].length).trimEnd().replace(/[ \t]#+$/, '')
      blocks.push(h(headings[level]!, { class: [headingSizes[level], 'font-semibold leading-tight'] }, renderInline(content)))
      continue
    }

    const item = listMarker.exec(line)
    if (item) {
      const start = item[1] === undefined ? undefined : Number(item[1])
      if (!list || (list.start === undefined) !== (start === undefined)) flush()
      list ??= { start, items: [] }
      list.items.push(renderListItem(line.slice(item[0].length)))
      continue
    }

    if (list) flush()
    paragraph.push(line)
  }

  flush()
  return h('div', { class: 'space-y-3 wrap-anywhere' }, blocks)
}
