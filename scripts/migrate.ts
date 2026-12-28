import { config } from 'dotenv'
import { registryConfig } from '../server/accounts/model'
import { openRegistry } from '../server/accounts/registry'
import { HttpError } from '../server/http/errors'

try {
  config({ quiet: true, path: process.env.DOTENV_CONFIG_PATH })
  const options = registryConfig()
  const registry = await openRegistry(options, { recoverFiles: false })
  try {
    const { rows: [result] } = await registry.pool.query<{ failed: number, pending: number }>(`
      select count(*) filter (where status = 'failed')::int as failed,
        count(*) filter (where status = 'creating')::int as pending
      from public.accounts`)
    if (result?.failed || result?.pending) {
      process.stderr.write(`Баз с ошибкой миграции ${result.failed}. Незавершённых операций ${result.pending}. Остальные аккаунты могут работать. Устраните причину и повторите миграции.\n`)
      process.exitCode = 1
    }
    else {
      process.stdout.write('Миграции NoteAI применены.\n')
    }
  }
  finally { await registry.close() }
}
catch (error) {
  process.stderr.write((error instanceof HttpError ? error.message : 'Не удалось применить миграции NoteAI. Проверьте настройки подключения и каталог миграций.') + '\n')
  process.exitCode = 1
}
