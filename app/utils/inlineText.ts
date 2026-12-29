import { h } from 'vue'
import type { VNode } from 'vue'

const groupedDigits = String.raw`\d{1,3}(?:\p{Zs}+\d{3})+`
const fraction = String.raw`(?:[.,]\d+)?`
const sign = String.raw`[+\-−]?`
const amount = String.raw`${sign}(?:${groupedDigits}|\d+)${fraction}`
const groupedNumber = String.raw`${sign}${groupedDigits}${fraction}(?!\p{Zs}+\d)`
const numberMarker = new RegExp(
  String.raw`(?<![\p{L}\p{N}_.,+\-−])(?:\p{Sc}\p{Zs}*${amount}|${amount}\p{Zs}*\p{Sc}|${groupedNumber})(?![\p{L}\p{N}_]|[.,]\d)`,
  'gu',
)

export function isGroupedNumber(text: string) {
  return text.matchAll(numberMarker).next().value?.[0] === text
}

export function renderInlineText(text: string): (string | VNode)[] {
  const children: (string | VNode)[] = []
  let offset = 0
  for (const match of text.matchAll(numberMarker)) {
    if (offset < match.index) children.push(text.slice(offset, match.index))
    children.push(h('span', { class: 'whitespace-pre wrap-normal' }, match[0]))
    offset = match.index + match[0].length
  }
  if (offset < text.length) children.push(text.slice(offset))
  return children
}
