import { z } from 'zod'

export const reminderSchema = z.enum(['off', 'start', '5m', '15m', '30m', '1h', '1d', 'morning', 'eve'])
export type Reminder = z.infer<typeof reminderSchema>
export const reminderLabels: Record<Reminder, string> = {
  start: 'В момент начала', '5m': 'За 5 минут', '15m': 'За 15 минут', '30m': 'За 30 минут',
  '1h': 'За час', '1d': 'За день', morning: 'В 9:00', eve: 'Накануне в 18:00', off: 'Не напоминать',
}

export function reminderOptions(timed: boolean): readonly Reminder[] {
  return timed ? ['start', '5m', '15m', '30m', '1h', '1d', 'off'] : ['morning', 'eve', 'off']
}

export function effectiveReminder(setting: Reminder | null | undefined, timed: boolean): Reminder {
  if (setting && reminderOptions(timed).includes(setting)) return setting
  return timed ? '15m' : 'morning'
}

export type DueReminder = {
  id: string
  version: number
  clientId: string
  title: string
  done: false | null
  startDate: string | null
  startAt: string | null
  dueAt: string
  started: boolean
}

export type ReminderPage = {
  items: DueReminder[]
  serverNow: string
  nextAt: string | null
}

export const reminderActionSchema = z.strictObject({
  action: z.enum(['dismiss', '10m', '1h', 'tomorrow']),
  clientIds: z.array(z.string().min(1).max(100)).min(1).max(1000),
})
export type ReminderAction = z.infer<typeof reminderActionSchema>
