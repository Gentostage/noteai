import type { RuleItem } from '../../shared/rules'

// Порог относится ко всему блоку. Записи по запросу не входят даже заголовком.
const inlineBytes = 12_000

export function ruleContext(items: RuleItem[]) {
  const full = items.filter(item => item.enabled).map(({ createdBy: _author, ...rule }) => rule)
  if (Buffer.byteLength(JSON.stringify(full)) <= inlineBytes) return full
  return full.map(({ text: _text, ...metadata }) => metadata)
}
