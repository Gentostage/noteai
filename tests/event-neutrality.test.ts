import { randomUUID } from 'node:crypto'
import { globSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { applyPlan, changeWidgets, readOverview } from '../server/engine'
import { useTestDatabase } from './database'

const russianPrefixes = [
  'кредит', 'ипотек', 'долгов', 'платёж', 'платеж', 'погаш', 'расход', 'доход', 'трат',
  'кошелё', 'кошеле', 'банк', 'покупк', 'переплат', 'финанс', 'таблет', 'лекарств', 'аптеч', 'абонемент',
  'трениров', 'заняти', 'закуп', 'препарат', 'абонент', 'фитнес', 'спорт', 'отжима', 'приседа',
  'повторени', 'ресторан', 'зарплат', 'аванс', 'займ', 'заём', 'процент', 'ипотеч', 'рубл', 'аптек',
  'ветеринар', 'обед', 'списани', 'списыва', 'бюджет', 'вкладчик', 'кредитк', 'дозиров', 'упражнен',
  'тысяч', 'медикамент', 'дебет', 'заёмщик', 'парковк', 'автомобил', 'питани',
]
const exactWords = new Set([
  'счёт', 'счета', 'счёта', 'счету', 'счёту', 'счете', 'счёте', 'счетом', 'счётом', 'счетов', 'счетам',
  'счетами', 'счетах', 'долг', 'долга', 'долгу', 'долге', 'долгом', 'долги',
  'account', 'accounts', 'bank', 'banks', 'banking', 'credit', 'credits', 'debt', 'debts', 'expense', 'expenses',
  'installment', 'installments', 'spending', 'income', 'finance', 'financial', 'loan', 'loans', 'mortgage',
  'mortgages', 'tablet', 'tablets', 'medication', 'medications', 'dosage', 'repayment', 'repayments', 'payment',
  'payments', 'workout', 'workouts', 'stock', 'subscription', 'routine', 'salary', 'rent',
  'gym', 'wallet', 'dumbbell', 'book', 'car', 'fitness', 'drug', 'dose', 'зп', 'кг', 'минутки',
  'счет', 'долгов', 'счётов', 'руб', 'rub', 'обмена', 'кредиторам',
])

// money и currency — тип данных и валюта. goal — сравнение агрегата с числом
// в app.goals. Запрет тематической справки topic:goal проверяет recipes.test.ts.
// Остальные технические омонимы допустимы только в указанных файлах.
const allowed: Record<string, readonly string[]> = {
  // Subscription — браузерная подписка Web Push и её идентификатор в реестре.
  'app/composables/useReminderNotifications.ts': ['subscription'],
  'server/accounts/registry.ts': ['subscription'],
  'server/push/subscriptions.ts': ['subscription'],
  'server/push/scheduler.ts': ['subscription'],
  'server/push/transport.ts': ['subscription'],
  'server/assistant/spending.ts': ['spending'], // фактическая стоимость запросов к модели
  'server/assistant/feed.ts': ['spending'], // импорт того же расчёта для журнала
  'shared/widgets.ts': ['wallet', 'dumbbell', 'book', 'car'], // совместимость ID сохранённых иконок
  'app/components/WidgetBlocks.vue': ['credit', 'wallet', 'dumbbell', 'book', 'car'], // технические имена Lucide
  'app/components/PlannerEditor.vue': ['book'], // i-lucide-book-open на кнопке «Просмотр»
  'server/runtime.ts': ['rub'], // значение настройки NOTEAI_CURRENCY по умолчанию
  'server/http/api.ts': ['rub'], // та же настройка в HTTP API
  'server/assistant/chat.ts': ['rub'], // та же настройка при создании чата
  'server/accounts/spend.ts': ['расход', 'расхода'], // стоимость модели для пользователя
  'app/components/UsersPage.vue': ['spending', 'расход'], // лимит общего ключа
  'app/components/AccountSettings.vue': ['расход', 'счёт'], // оплата собственного ключа OpenAI
  'app/utils/accountFormat.ts': ['spending'], // подпись к этому лимиту
}

// Account — учётная запись NoteAI. Допуск только в реестре и там, где
// проверяется сессия или выбирается персональное хранилище и его квота.
const identityFiles = new Set([
  'server/push/subscriptions.ts', 'server/push/scheduler.ts', 'server/push/transport.ts',
  'app/composables/useReminders.ts', 'app/utils/reminderAddress.ts',
  'server/accounts/auth.ts', 'server/accounts/databases.ts', 'server/accounts/instances.ts', 'server/accounts/keys.ts',
  'server/accounts/agent-keys.ts', 'server/http/mcp.ts', 'server/mcp/tools.ts',
  'server/accounts/model.ts', 'server/accounts/quota.ts', 'server/accounts/registry.ts', 'server/accounts/settings.ts',
  'server/accounts/spend.ts', 'server/runtime.ts', 'server/http/accounts.ts', 'server/http/events.ts', 'server/http/api.ts',
  'server/files/index.ts', 'server/restore/index.ts', 'shared/accounts.ts', 'shared/model.ts',
  'app/components/AccountSettings.vue', 'app/components/UsersPage.vue', 'app/components/NoteWorkspace.vue',
  'app/components/NotesPane.vue', 'app/components/PlannerNotes.vue', 'app/components/QuickNotes.vue', 'app/components/BoardPage.vue',
  'app/components/EntryPhrase.vue', 'app/components/PlannerPane.vue',
  'app/pages/index.vue', 'app/utils/accountFormat.ts', 'app/composables/useAccountSession.ts',
  'app/composables/useWorkspacePanel.ts', 'app/composables/useDocumentDrafts.ts', 'app/composables/useNoteApi.ts',
  'app/composables/useNoteChat.ts', 'app/composables/usePlannerPages.ts', 'app/composables/useSidebarTree.ts',
  'app/composables/useReminderNotifications.ts', 'app/composables/useRestoreArchive.ts', 'app/composables/useEditorFiles.ts',
])

function subjectWords(text: string) {
  const words = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]+/gu)
  return words?.filter(word => exactWords.has(word) || russianPrefixes.some(prefix => word.startsWith(prefix))
    || /^\d+[кk]$/u.test(word)) ?? []
}

it('приложение, сервер и общая модель не содержат зашитых тем и речевых привычек', () => {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const files = globSync(['server/**/*', 'shared/**/*', 'app/**/*'], { cwd: root })
    .filter(file => statSync(join(root, file)).isFile()).sort()
  expect(files).toContain('server/engine/widget-suggestions.ts')
  expect(files).toContain('server/assistant/prompt.ts')
  expect(files).toContain('app/components/NoteWorkspace.vue')
  expect(files).toContain('shared/events.ts')
  const matches: string[] = []
  for (const file of files) {
    const lines = [file, ...readFileSync(join(root, file), 'utf8').split('\n')]
    for (const [number, line] of lines.entries()) {
      for (const word of subjectWords(line)) {
        if ((word === 'account' || word === 'accounts') && identityFiles.has(file)) continue
        if (!allowed[file]?.includes(word)) matches.push(`${file}:${number} ${word}`)
      }
    }
  }
  expect(matches).toEqual([])
})

describe('автоматический обзор таблицы событий', () => {
  const pool = useTestDatabase()

  it('в автоматических последних записях и счётчике показывает факты, а сохранённый список сохраняет свой период', async () => {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Читательский клуб', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Чтения', ref: 'readings' },
      { op: 'addField', collectionId: '$readings', name: 'Название', type: 'text', ref: 'title' },
      { op: 'setTitleField', collectionId: '$readings', fieldId: '$title' },
      { op: 'addField', collectionId: '$readings', name: 'Дата регистрации', type: 'date', ref: 'registration' },
      { op: 'addField', collectionId: '$readings', name: 'Взнос', type: 'money', ref: 'fee' },
      { op: 'addField', collectionId: '$readings', name: 'День чтения', type: 'date', ref: 'effectiveDay' },
      { op: 'addField', collectionId: '$readings', name: 'Страницы', type: 'integer', ref: 'pages' },
      { op: 'setEvent', collectionId: '$readings', event: { dateFieldId: '$effectiveDay', valueFieldId: '$pages' } },
      { op: 'createRecord', collectionId: '$readings', values: {
        $title: 'Повести', $registration: '2030-04-04', $effectiveDay: '2030-04-03', $pages: 24,
        $fee: { amount: '20', currency: 'RUB' },
      } },
      { op: 'createRecord', collectionId: '$readings', ref: 'future', values: {
        $title: 'Стихи', $registration: '2030-04-01', $effectiveDay: '2030-04-05', $pages: 8,
        $fee: { amount: '10', currency: 'RUB' },
      } },
    ], { pool, clientId: randomUUID(), source: 'Тест приоритета настроек события' })

    const { items: [count, latest] } = await readOverview({ pool, sectionId: refs.section, now: new Date('2030-04-04T12:00:00Z') })
    expect(count?.sources.value).toMatchObject({ collectionId: refs.readings, timeline: 'current' })
    expect(count?.data.value?.rows).toEqual([{ count: '1' }])
    expect(latest?.bindings.data).toMatchObject({ query: { timeline: 'current', select: [
      { key: 'column0', field: { fieldId: refs.title } },
      { key: 'column1', field: { fieldId: refs.effectiveDay } },
      { key: 'column2', field: { fieldId: refs.pages } },
    ] } })
    expect(latest?.data.data?.rows).toMatchObject([
      { column0: 'Повести', column1: '2030-04-03', column2: 24 },
    ])
    const tomorrow = await readOverview({ pool, sectionId: refs.section, now: new Date('2030-04-05T00:00:00Z') })
    expect(tomorrow.items[1]?.data.data?.rows[0]).toMatchObject({ id: refs.future, column0: 'Стихи' })

    await changeWidgets([{
      op: 'create', sectionId: refs.section, title: 'Прежний список', template: 'list', bindings: {
        data: { kind: 'query', query: { collectionId: refs.readings, select: [
          { key: 'name', field: { fieldId: refs.title } }, { key: 'day', field: { fieldId: refs.effectiveDay } },
        ] } },
      },
    }], { pool, clientId: randomUUID(), source: 'Сохранённый список' })
    const before = await readOverview({ pool, sectionId: refs.section, now: new Date('2030-04-04T12:00:00Z') })
    const stored = before.items.find(item => item.title === 'Прежний список')
    expect(stored?.data.data?.rows).toHaveLength(2)
    expect(stored?.data.data?.plannedIds).toEqual([refs.future])
  })
})
