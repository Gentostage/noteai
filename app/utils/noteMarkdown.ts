import { h } from 'vue'
import type { VNode } from 'vue'
import { isGroupedNumber, renderInlineText } from './inlineText'

const headings = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const
const headingSizes = ['text-xl', 'text-lg', 'text-base', 'text-base', 'text-sm', 'text-sm']
const headingMarker = /^ {0,3}(#{1,6})[ \t]+/
const listMarker = /^ {0,3}(?:(\d{1,9})[.)]|[-+*])[ \t]+/
const taskMarker = /^\[([ xX])\](?:[ \t]+|$)/
// Каждый маркер ограничивает своё содержимое, чтобы незакрытые конструкции не пересканировали строку.
const inlineMarker = /!?\[([^[\]\n]+)\]\(([^()[\]\s]+)\)|\*\*([^*\n]+)\*\*/g
const phoneMarker = /(?<![\p{L}\p{N}\p{Pd}_+./@%:=?&])(?:\+?\d{1,3}[\p{Zs}\p{Pd}\t]?)?(?:\(\d{2,5}\)|\d)(?:[\p{Zs}\p{Pd}\t]?\d){6,14}(?![\p{L}\p{N}\p{Pd}_+/@%=]|[.:]\d)/gu

export function notePreviewText(text: string, title?: string) {
  const preview = text.split(/\r?\n/)
    .map(line => line.replace(headingMarker, '').replace(listMarker, '').replace(taskMarker, ''))
    .filter(line => line.trim()).join(' · ').replace(inlineMarker, '$1$3').replace(/\s+/g, ' ').trim()
  return preview === title?.replace(/\s+/g, ' ').trim() ? '' : preview
}

export function linkHref(address: string) {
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

function* phoneLinks(text: string) {
  for (const match of text.matchAll(phoneMarker)) {
    const [label] = match
    const digits = label.replace(/\D/g, '')
    if (digits.length >= 10 && digits.length <= 15 && !isGroupedNumber(label)) {
      yield { index: match.index, label, href: 'tel:' + (label.startsWith('+') ? '+' : '') + digits }
    }
  }
}

export function hasPhoneNumber(text: string) {
  return !phoneLinks(text).next().done
}

export function renderPhoneText(text: string): (string | VNode)[] {
  const children: (string | VNode)[] = []
  let offset = 0
  for (const { index, label, href } of phoneLinks(text)) {
    if (offset < index) children.push(...renderInlineText(text.slice(offset, index)))
    children.push(h('a', {
      href,
      class: 'relative z-10 rounded-sm font-medium text-primary underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-primary',
      onClick: stopLinkClick,
    }, label))
    offset = index + label.length
  }
  if (offset < text.length) children.push(...renderInlineText(text.slice(offset)))
  return children
}

function renderInline(text: string, phones: boolean): (string | VNode)[] {
  const children: (string | VNode)[] = []
  let offset = 0
  const plain = phones ? renderPhoneText : renderInlineText

  for (const match of text.matchAll(inlineMarker)) {
    const [marker, label, address, bold] = match
    let node: string | VNode = marker
    if (address !== undefined) {
      const href = marker.startsWith('!') ? undefined : linkHref(address)
      if (href) {
        node = h('a', {
          href,
          target: '_blank',
          rel: 'noopener noreferrer',
          class: 'text-primary underline underline-offset-2',
          onClick: stopLinkClick,
        }, renderInlineText(label!))
      }
    }
    else {
      node = h('strong', { class: 'font-semibold' }, plain(bold!))
    }

    if (offset < match.index) children.push(...plain(text.slice(offset, match.index)))
    children.push(node)
    offset = match.index + marker.length
  }
  if (offset < text.length) children.push(...plain(text.slice(offset)))
  return children
}

function renderListItem(text: string, phones: boolean) {
  const task = taskMarker.exec(text)
  if (!task) return h('li', { class: 'whitespace-pre-wrap' }, renderInline(text, phones))

  return h('li', { class: 'list-none whitespace-pre-wrap' }, [
    h('input', {
      type: 'checkbox',
      disabled: true,
      checked: task[1] !== ' ',
      'aria-label': 'Отметка выполнения',
      class: 'me-2 size-4 align-[-0.125em] accent-primary',
    }),
    ...renderInline(text.slice(task[0].length), phones),
  ])
}

export function renderNoteMarkdown(text: string, phones = false) {
  const blocks: VNode[] = []
  let paragraph: string[] = []
  let list: { start: number | undefined, items: VNode[] } | undefined

  function flush() {
    if (paragraph.length) {
      blocks.push(h('p', { class: 'whitespace-pre-wrap' }, renderInline(paragraph.join('\n'), phones)))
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
      blocks.push(h(headings[level]!, { class: [headingSizes[level], 'font-semibold leading-tight'] }, renderInline(content, phones)))
      continue
    }

    const item = listMarker.exec(line)
    if (item) {
      const start = item[1] === undefined ? undefined : Number(item[1])
      if (!list || (list.start === undefined) !== (start === undefined)) flush()
      list ??= { start, items: [] }
      list.items.push(renderListItem(line.slice(item[0].length), phones))
      continue
    }

    if (list) flush()
    paragraph.push(line)
  }

  flush()
  return h('div', { class: 'space-y-3 wrap-anywhere' }, blocks)
}
