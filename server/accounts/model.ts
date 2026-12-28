import { join, resolve } from 'node:path'
import { z } from 'zod'

// Только внутренний тип реестра. Наружу возвращаем явный список полей AccountInfo.
export type Account = {
  id: string
  name: string
  admin: boolean
  enabled: boolean
  password_hash: string | null
  invite_hash: string | null
  invite_expires_at: Date | null
  database_name: string
  role_name: string | null
  db_password: string | null
  time_zone: string
  quota_mb: number | null
  empty_bytes: string
  shared_key: boolean
  monthly_limit: string | null
  key_cipher: string | null
  key_suffix: string | null
  status: 'creating' | 'ready' | 'deleting' | 'failed'
  created_at: Date
}

export type RegistryConfig = {
  databaseUrl: string
  accountsUrl?: string
  filesDir: string
  timeZone: string
  migrationsDir?: string
  adminName: string
}

export const accountName = z.string().trim().min(1).max(50).regex(/^[^\p{C}]+$/u)

export function accountFiles(config: RegistryConfig, account: Pick<Account, 'id' | 'admin'>) {
  return account.admin ? config.filesDir : join(config.filesDir, '.users', z.uuid().parse(account.id))
}

export function registryConfig(): RegistryConfig {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error('В окружении сервера не задан DATABASE_URL.')
  const name = accountName.safeParse(process.env.NOTEAI_ADMIN_NAME || 'admin')
  if (!name.success) throw new Error('Проверьте NOTEAI_ADMIN_NAME. Нужно имя от 1 до 50 знаков.')
  const timeZone = process.env.NOTEAI_TIME_ZONE || 'Europe/Moscow'
  try { new Intl.DateTimeFormat('ru-RU', { timeZone }) }
  catch { throw new Error('Проверьте NOTEAI_TIME_ZONE. Нужен часовой пояс IANA.') }
  return {
    databaseUrl, timeZone, adminName: name.data,
    filesDir: resolve(process.env.NOTEAI_FILES_DIR || '.data/files'),
    accountsUrl: process.env.NOTEAI_ACCOUNTS_URL || undefined,
    migrationsDir: resolve(process.env.NOTEAI_MIGRATIONS_DIR || 'drizzle'),
  }
}
