import { createInterface } from 'node:readline'
import { config } from 'dotenv'
import { Pool } from 'pg'
import { setPassword } from '../server/auth'
import { HttpError } from '../server/http/errors'

async function readPassword(): Promise<string> {
  const terminal = process.stdin.isTTY === true
  const input = createInterface({ input: process.stdin, terminal, crlfDelay: Infinity, historySize: 0 })
  if (terminal) process.stderr.write('Новый пароль: ')
  try {
    for await (const line of input) return line
    return ''
  }
  finally {
    input.close()
    if (terminal) process.stderr.write('\n')
  }
}

async function main(): Promise<void> {
  if (process.argv.length !== 2) throw new Error('Вводите пароль через stdin или приглашение в терминале')

  config({ quiet: true })
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error('Укажите DATABASE_URL в окружении или в .env')

  const password = await readPassword()
  const pool = new Pool({ connectionString })
  try {
    await setPassword(pool, password)
  }
  catch (error) {
    if (error instanceof HttpError) throw error
    throw new Error('Не удалось установить пароль. Проверьте подключение к БД и применение миграций.', { cause: error })
  }
  finally {
    await pool.end()
  }
  process.stdout.write('Пароль установлен. Активные сессии отозваны.\n')
}

try {
  await main()
}
catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Не удалось установить пароль'}\n`)
  process.exitCode = 1
}
