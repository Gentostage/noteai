import { expect, it } from 'vitest'
import { pricingFor, requestCost } from '../server/assistant/pricing'

const terra = pricingFor('gpt-6.1-terra')
const zero = { input: 0, cached: 0, written: 0, written30m: 0, written12h: 0, output: 0, reasoning: 0 }

it('оплачивает обычный вход и выход без повторного начисления за reasoning', () => {
  expect(requestCost(terra, { ...zero, input: 100, output: 20, reasoning: 15 })).toBe('0.00020000')
})

it('точно учитывает чтение кеша и запись на оба срока при переходе на длинный контекст', () => {
  const usage = {
    input: 272_000, cached: 60_000, written: 20_000, written30m: 10_000, written12h: 10_000,
    output: 1_000, reasoning: 800,
  }
  expect(requestCost(terra, usage)).toBe('0.23750000')
  expect(requestCost(terra, { ...usage, input: 272_001 })).toBe('0.47250200')
  expect(requestCost(terra, { ...zero, input: 1, cached: 1 })).toBe('0.00000005')
})

it('различает нулевой расход и неизвестную стоимость', () => {
  expect(requestCost(terra, zero)).toBe('0.00000000')
  expect(requestCost(terra)).toBeNull()
  expect(requestCost(pricingFor('unknown-model'), zero)).toBeNull()
  expect(requestCost(terra, { ...zero, input: 1, cached: 2 })).toBeNull()
})
