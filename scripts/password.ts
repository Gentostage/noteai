import { createInterface } from 'node:readline'
import { config } from 'dotenv'
import { newPassword } from '../server/accounts/auth'
import { registryConfig } from '../server/accounts/model'
import { openRegistry } from '../server/accounts/registry'
import { hashPassword } from '../server/auth/password'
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
  if (process.argv.length !== 2) throw new HttpError(400, 'PASSWORD', 'Вводите пароль через stdin или приглашение в терминале.')

  config({ quiet: true, path: process.env.DOTENV_CONFIG_PATH })
  const { data: password } = newPassword.safeParse(await readPassword())
  if (!password) throw new HttpError(400, 'PASSWORD', 'Пароль должен содержать не менее 8 знаков и не более 1024 байт.')
  const registry = await openRegistry(registryConfig(), { recoverFiles: false })
  try {
    const user = await registry.setAdminPassword(await hashPassword(password))
    if (user.status !== 'ready') throw new HttpError(503, 'MIGRATION', 'База администратора не готова. Проверьте миграции.')
  }
  finally {
    await registry.close()
  }
  process.stdout.write('Пароль установлен. Активные сессии отозваны.\n')
}

try {
  await main()
}
catch (error) {
  process.stderr.write(`${error instanceof HttpError ? error.message : 'Не удалось установить пароль. Проверьте настройки PostgreSQL.'}\n`)
  process.exitCode = 1
}
