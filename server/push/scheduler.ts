import type { Pool } from 'pg'
import type { DueReminder, ReminderPage } from '../../shared/reminders'
import { formatCell } from '../../shared/format'
import type { Account } from '../accounts/model'
import { logFailure } from '../log'
import { activeDevices, vapidKeys } from './subscriptions'
import { pushTopic, sendPush, type Device, type NotificationData, type PushFetch, type PushKeys } from './transport'

const hour = 3600_000
const retryDelays = [10_000, 60_000, 5 * 60_000]
type Receipt = { subscription_id: string, topic: string, attempts: number, retry_at: Date | null }
type Options = { secret?: string, pushFetch?: PushFetch }
type ReadPage = (user: Account, since: Date) => Promise<ReminderPage>

function retryTime(attempts: number, expires: number, after?: string | null) {
  const wait = retryDelays[attempts - 1]
  if (!wait) return null
  const now = Date.now()
  const requested = after && (/^\d+$/.test(after) ? now + Number(after) * 1000 : Date.parse(after))
  const when = Math.max(now + wait, requested || 0)
  return when <= expires ? new Date(when) : null
}

function notification(user: Account, item: DueReminder): NotificationData {
  return {
    title: [...item.title].slice(0, 240).join(''),
    body: item.startAt
      ? formatCell(item.startAt, { type: 'datetime', unit: null }, user.time_zone)
      : formatCell(item.startDate, { type: 'date', unit: null }, user.time_zone),
    tag: pushTopic(user.id, item.clientId), entryId: item.id, accountId: user.id, clientId: item.clientId,
  }
}

// Один таймер на процесс. В памяти только ID и ближайшие моменты. При пробуждении
// перечитываем актуальные дела и сеансы, в том числе перед каждой отложенной попыткой.
export function createPushScheduler(pool: Pool, options: Options, read: ReadPage, restoring: (id: string) => boolean) {
  const deadlines = new Map<string, number>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void> | undefined
  let keys: PushKeys | null = null
  let stopped = false

  function arm() {
    clearTimeout(timer)
    if (stopped || running || !deadlines.size) return
    const delay = Math.min(...deadlines.values()) - Date.now()
    timer = setTimeout(() => { void flush() }, Math.min(2147000000, Math.max(delay, 0)))
    timer.unref()
  }

  function changed(id: string) {
    if (!keys || stopped) return
    deadlines.set(id, 0)
    arm()
  }

  async function deliver(id: string, device: Device, data: NotificationData, due: number, receipt?: Receipt) {
    if (receipt && !receipt.retry_at) return
    if (receipt?.retry_at && receipt.retry_at.getTime() > Date.now()) return receipt.retry_at
    const expires = due + hour
    if (Date.now() > expires || stopped || deadlines.has(id)) return
    const active = async () => {
      const current = await pool.query(`select 1 ${activeDevices} and a.id=$1 and p.id=$2`, [id, device.id])
      return !!current.rowCount && !stopped && !restoring(id) && !deadlines.has(id) && Date.now() <= expires
    }
    const ttl = Math.max(1, Math.ceil((expires - Date.now()) / 1000))
    let response
    try {
      response = await sendPush(device, keys!, data, ttl, active, options.pushFetch)
    }
    catch {
      // Ошибка сети может содержать URL с секретом подписки.
      response = { status: 503 }
    }
    if (!response) return
    if (response.status === 404 || response.status === 410) {
      await pool.query('delete from push_subscriptions where id=$1', [device.id])
      return
    }
    const attempts = (receipt?.attempts ?? 0) + 1
    const retry = response.status === 429 || response.status >= 500
      ? retryTime(attempts, expires, response.retryAfter) : null
    // Отзыв сеанса во время fetch мог уже удалить эту подписку.
    await pool.query(`insert into push_deliveries(subscription_id,topic,due_at,attempts,retry_at)
      select id,$2,$3,$4,$5 from push_subscriptions where id=$1
      on conflict (subscription_id,topic) do update set attempts=excluded.attempts,retry_at=excluded.retry_at`,
    [device.id, data.tag, new Date(due), attempts, retry])
    return retry
  }

  async function check(id: string): Promise<number> {
    const { rows: [user] } = await pool.query<Account>(`select a.* ${activeDevices} and a.id=$1 limit 1`, [id])
    if (!user || stopped) return Infinity
    if (restoring(id)) return Date.now() + 1000
    const since = new Date(Date.now() - hour)
    const { rows: devices } = await pool.query<Device>(`select p.* ${activeDevices} and a.id=$1`, [id])
    if (!devices.length || stopped) return Infinity
    const { rows } = await pool.query<Receipt>(
      'select * from push_deliveries where subscription_id = any($1::uuid[]) and due_at >= $2',
      [devices.map(d => d.id), since])
    const receipts = new Map(rows.map(r => [r.subscription_id + r.topic, r]))
    const page = await read(user, since)
    let next = page.nextAt ? Date.parse(page.nextAt) : Infinity
    const items = page.items.map(item => ({ due: Date.parse(item.dueAt), data: notification(user, item) }))
    for (const device of devices) {
      const created = device.created_at.getTime()
      const welcome = { title: 'Уведомления включены', body: 'NoteAI', tag: pushTopic(device.id, 'enabled'), accountId: id }
      for (const { due, data } of [{ due: created, data: welcome }, ...items]) {
        if (stopped || deadlines.has(id)) return Infinity
        if (restoring(id)) return Date.now() + 1000
        if (due < created || due < since.getTime()) continue
        const retry = await deliver(id, device, data, due, receipts.get(device.id + data.tag))
        if (retry) next = Math.min(next, retry.getTime())
      }
    }
    return restoring(id) ? Date.now() + 1000 : next
  }

  async function drain() {
    for (const [id, at] of [...deadlines]) {
      if (stopped) return
      if (at > Date.now()) continue
      deadlines.delete(id)
      let next
      try { next = await check(id) }
      catch (error) {
        if (!stopped) logFailure('проверка напоминаний', error)
        next = Date.now() + 15_000
      }
      // Если данные изменились во время чтения или отправки, уже назначена немедленная проверка.
      if (!stopped && isFinite(next) && !deadlines.has(id)) deadlines.set(id, next)
    }
  }

  function flush() {
    return running ??= drain().finally(() => {
      running = undefined
      arm()
    })
  }

  return {
    get publicKey() { return keys?.publicKey },
    async start() {
      try { keys = await vapidKeys(pool, options.secret) }
      catch (error) {
        logFailure('ключ уведомлений', error)
        return
      }
      if (!keys || stopped) return
      const { rows } = await pool.query<{ id: string }>(`select distinct a.id ${activeDevices}`)
      for (const { id } of rows) deadlines.set(id, 0)
      arm()
    },
    changed,
    async hasDevice(id: string) {
      return !!keys && !!(await pool.query(`select 1 ${activeDevices} and a.id=$1 limit 1`, [id])).rowCount
    },
    stop() {
      stopped = true
      clearTimeout(timer)
      deadlines.clear()
      // Уже начатый fetch завершается вместе с записью квитанции до снятия блокировки процесса.
      return running
    },
  }
}
