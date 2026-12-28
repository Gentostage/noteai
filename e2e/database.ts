import { randomBytes } from 'node:crypto'
import { openRegistry } from '../server/accounts/registry'
import type { RegistryConfig } from '../server/accounts/model'
import { hashPassword } from '../server/auth/password'
import { withAccountDatabases } from '../tests/users-fixture'

export type TestDatabase = { config: RegistryConfig, connection: string, password: string }

// Этот процесс живёт до закрытия IPC. Даже при аварии воркера Playwright
// он доведёт finally до конца и удалит только ресурсы собственного теста.
if (!process.send) throw new Error('Временную базу запускает фикстура Playwright.')
const finished = new Promise<void>(resolve => process.once('disconnect', resolve))

await withAccountDatabases(async (config) => {
  const registry = await openRegistry(config)
  const password = randomBytes(24).toString('base64url')
  try {
    const user = await registry.setAdminPassword(await hashPassword(password))
    const connection = registry.connection(user)
    if (process.connected) process.send?.({ config, connection, password } satisfies TestDatabase)
  }
  finally { await registry.close() }
  await finished
})
