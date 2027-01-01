import { entryMarkdown } from './entry-links'

export function boardMarkdown(body: string) {
  const text = body.replace(/\r\n?/g, '\n')
  let done = 0
  let total = 0
  const attachments: string[] = []
  entryMarkdown.parse(text).iterate({
    enter({ name, from, to }) {
      if (name === 'TaskMarker') {
        total++
        if (text[from + 1] !== ' ') done++
      }
      else if (name === 'EntryFile') attachments.push(text.slice(from + 3, to - 2))
    },
  })
  return { checklist: total ? { done, total } : null, attachments }
}
