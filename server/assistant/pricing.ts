import type { ModelUsage } from './provider'

type Rates = {
  input: string
  cached: string
  write30m: string
  write12h: string
  output: string
}

export type ModelPricing = {
  currency: 'USD'
  tokensPerRate: 1_000_000
  standardMaxInput: number
  standard: Rates
  long: Rates
}

const prices = new Map<string, ModelPricing>([
  ['gpt-6.1-terra', {
    currency: 'USD',
    tokensPerRate: 1_000_000,
    standardMaxInput: 272_000,
    standard: { input: '1', cached: '0.05', write30m: '1.25', write12h: '2.50', output: '5' },
    long: { input: '2', cached: '0.10', write30m: '2.50', write12h: '5', output: '7.50' },
  }],
])

export function pricingFor(model: string): ModelPricing | null {
  return prices.get(model) ?? null
}

export function transcriptionCost(model: string, audioMs: number): string | null {
  if (model !== 'gpt-transcribe') return null
  // 0,0045 доллара за минуту. Одна миллисекунда стоит 75 миллиардных доллара.
  const total = BigInt(audioMs) * 75n
  return `${total / 1_000_000_000n}.${String(total % 1_000_000_000n).padStart(9, '0')}`
}

const centsPerDollar = BigInt(100)

function cents(rate: string): bigint {
  const [whole, fraction = ''] = rate.split('.')
  return BigInt(whole!) * centsPerDollar + BigInt(fraction.padEnd(2, '0'))
}

export function requestCost(pricing: ModelPricing | null, usage?: ModelUsage): string | null {
  if (!pricing || !usage) return null
  const { input, cached, written, written30m, written12h, output } = usage
  const ordinaryInput = input - cached - written
  if (ordinaryInput < 0 || written30m + written12h !== written) return null
  const rates = input <= pricing.standardMaxInput ? pricing.standard : pricing.long
  // В ставках центы за миллион токенов. Reasoning уже входит в output.
  const total = BigInt(ordinaryInput) * cents(rates.input) + BigInt(cached) * cents(rates.cached)
    + BigInt(written30m) * cents(rates.write30m) + BigInt(written12h) * cents(rates.write12h)
    + BigInt(output) * cents(rates.output)
  const scale = centsPerDollar * BigInt(pricing.tokensPerRate)
  return `${total / scale}.${String(total % scale).padStart(8, '0')}`
}
