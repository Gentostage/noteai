const tokens = new Intl.NumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: 1 })
const tokenForms = new Intl.PluralRules('ru-RU')

export function formatTokenCount(count: number) {
  return tokens.format(count)
}

export function formatTokens(count: number) {
  const form = count < 1000 ? tokenForms.select(count) : 'many'
  const word = form === 'one' ? 'токен' : form === 'few' ? 'токена' : 'токенов'
  return formatTokenCount(count) + ' ' + word
}
