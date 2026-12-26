import { parseArgs } from 'node:util'
import { Pool } from 'pg'
import { timelineSchema } from '../shared/events'
import { EngineError, parse } from '../server/engine/errors'
import {
  applyRollupMigration, listRollupMigrations, previewRollupMigration, undoRollupMigration,
} from '../server/engine/rollup-preview'

const usage = `npx tsx scripts/rollup-migration.ts <команда> --db-env <переменная окружения>

  list     Показать своды и возможные поля даты
  preview  --field <ID свода> [--date-field <ID даты>] [--timeline current|all|future] [--movements]
  apply    --field <ID свода> [те же параметры] --confirm <confirmation из preview> --apply
  undo     --group <groupId из apply> --apply

Для preview и apply можно задать --time-zone <часовой пояс IANA>.
По умолчанию используются NOTEAI_TIME_ZONE или Europe/Moscow и режим current.
Дата берётся из настройки исходной таблицы или sinceLast. Если оба поля отсутствуют, укажите --date-field.
--movements включает учёт перемещений для подходящего свода.
`

const optionsByCommand = {
  list: [],
  preview: ['field', 'date-field', 'timeline', 'movements', 'time-zone'],
  apply: ['field', 'date-field', 'timeline', 'movements', 'time-zone', 'confirm', 'apply'],
  undo: ['group', 'apply', 'time-zone'],
} as const

function required(value: string | undefined, option: string) {
  if (!value) throw new EngineError('VALIDATION', `Укажите --${option}.`)
  return value
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'db-env': { type: 'string' },
      'time-zone': { type: 'string' },
      'help': { type: 'boolean', short: 'h' },
      'field': { type: 'string' },
      'date-field': { type: 'string' },
      'timeline': { type: 'string' },
      'movements': { type: 'boolean' },
      'confirm': { type: 'string' },
      'apply': { type: 'boolean' },
      'group': { type: 'string' },
    },
  })
  if (values.help || !process.argv.slice(2).length) {
    process.stdout.write(usage)
    return
  }
  const [command] = positionals
  if (positionals.length !== 1 || (command !== 'list' && command !== 'preview' && command !== 'apply' && command !== 'undo')) {
    throw new EngineError('VALIDATION', 'Выберите одну из команд list, preview, apply, undo.')
  }
  const allowed = new Set<string>(['db-env', ...optionsByCommand[command]])
  for (const option of Object.keys(values)) {
    if (!allowed.has(option)) throw new EngineError('VALIDATION', `Для ${command} параметр --${option} недоступен.`)
  }
  if ((command === 'apply' || command === 'undo') && !values.apply) {
    throw new EngineError('VALIDATION', `Для ${command} требуется явный флаг --apply.`)
  }
  const env = required(values['db-env'], 'db-env')
  if (!/^[a-z_][a-z0-9_]*$/i.test(env)) throw new EngineError('VALIDATION', 'Укажите имя переменной окружения в --db-env.')
  const connectionString = process.env[env]
  const url = connectionString && URL.parse(connectionString)
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname.length <= 1) {
    throw new EngineError('VALIDATION', `Укажите в ${env} URL PostgreSQL с именем базы.`)
  }
  const timeZone = values['time-zone'] ?? process.env.NOTEAI_TIME_ZONE ?? 'Europe/Moscow'
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000 })
  try {
    let result: unknown
    if (command === 'list') result = await listRollupMigrations(pool)
    else if (command === 'undo') result = await undoRollupMigration(required(values.group, 'group'), { pool, timeZone })
    else {
      const input = {
        fieldId: required(values.field, 'field'), dateFieldId: values['date-field'],
        timeline: parse(timelineSchema.optional(), values.timeline), movements: values.movements,
      }
      const context = { pool, timeZone }
      result = command === 'preview' ? await previewRollupMigration(input, context)
        : await applyRollupMigration(input, required(values.confirm, 'confirm'), context)
    }
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  }
  finally {
    await pool.end()
  }
}

try {
  await main()
}
catch (error) {
  const argError = error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS_')
  const message = error instanceof EngineError ? error.message
    : argError ? 'Проверьте параметры команды. Список доступных параметров показывает --help.'
      : 'Не удалось выполнить команду. Проверьте подключение к базе и применение миграций.'
  process.stderr.write(`${message}\n`)
  process.exitCode = 1
}
