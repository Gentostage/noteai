import { asc, eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db } from '../../server/db'
import { modelRequests } from '../../server/db/schema'

export function readRequests(pool: Pool, messageId: string) {
  const { outcome, input, cached, written, written30m, written12h, output, reasoning, durationMs, cost } = modelRequests
  return db(pool).select({ outcome, input, cached, written, written30m, written12h, output, reasoning, durationMs, cost })
    .from(modelRequests).where(eq(modelRequests.messageId, messageId)).orderBy(asc(modelRequests.startedAt))
}

export type RequestUsage = Awaited<ReturnType<typeof readRequests>>[number]
const tokenFields = ['input', 'cached', 'written', 'written30m', 'written12h', 'output', 'reasoning'] as const
const costScale = BigInt(100_000_000)

function costUnits(cost: string) {
  const [whole, fraction = ''] = cost.split('.')
  return BigInt(whole!) * costScale + BigInt(fraction.padEnd(8, '0'))
}

function costText(units: bigint) {
  return `${units / costScale}.${String(units % costScale).padStart(8, '0')}`
}

export function formatRequest(request: RequestUsage) {
  const tokens = tokenFields.map(field => `${field}=${request[field] ?? '—'}`).join(', ')
  const duration = request.durationMs === null ? '' : `, ${request.durationMs} мс`
  return `${request.outcome}${duration}, ${tokens}, ${request.cost === null ? 'цена неизвестна' : `$${request.cost}`}`
}

export function totalPrice(requests: readonly Pick<RequestUsage, 'cost'>[], attempts = requests.length) {
  const costs = requests.flatMap(request => request.cost ?? [])
  const knownCost = costText(costs.reduce((sum, cost) => sum + costUnits(cost), BigInt(0)))
  const unknown = Math.max(attempts, requests.length) - costs.length
  if (!unknown) return `$${knownCost}`
  const subtotal = costs.length ? `известно $${knownCost}` : 'цена неизвестна'
  return `${subtotal}, запросов без цены ${unknown}`
}

export function summarizeRequests(requests: readonly RequestUsage[]) {
  const tokens = tokenFields.map((field) => {
    const values = requests.flatMap(request => request[field] ?? [])
    const total = values.reduce((sum, value) => sum + value, 0)
    const missing = requests.length - values.length
    return `${field}=${values.length ? total : '—'}${missing ? ` (неизвестно у ${missing})` : ''}`
  }).join(', ')
  return `запросов ${requests.length}, ${tokens}, ${totalPrice(requests)}`
}
