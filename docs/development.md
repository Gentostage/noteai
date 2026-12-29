# Разработка

Правила проекта и устройство: [AGENTS.md](../AGENTS.md) и [архитектура](architecture.md).

## Проверки

```sh
npx playwright install chromium   # один раз
npm run check                     # типы, линтер, Vitest, сборка и Playwright
```

Модель подставная, платных запросов нет. Нужен запущенный PostgreSQL. Тесты берут `TEST_DATABASE_URL` как основу имени и создают собственные временные базы, рабочая не участвует.

Отдельно: `npx vitest run tests/home.test.ts`, после сборки `npx playwright test --shard=1/4`. Vitest не запускайте одновременно со сборкой и Playwright. Трассы упавших сценариев лежат в `test-results/`.

Собранное приложение: `node --env-file=.env .output/server/index.mjs`. `npm run build:tools` добавляет к сборке миграции и смену пароля, которым не нужны `node_modules`: `node .output/tools/migrate.mjs`, `node .output/tools/password.mjs`.

## Миграции

Системные таблицы описаны в [schema.ts](../server/db/schema.ts). После правки: `npx drizzle-kit generate --name=<имя>`, проверить SQL, `npm run db:migrate`. Применённые миграции не меняются. Таблицы пользователя создаёт движок в схеме `data`.

## Проверка фраз на модели

```sh
npm run eval -- --list                      # сценарии, модель не вызывается
npm run eval -- --prompt-size               # размер инструкций и схем в байтах
npm run eval -- --scenarios chat-expense    # один сценарий через подписку ChatGPT
```

По умолчанию работает подписка: нужен Codex CLI с входом через ChatGPT. Каждый шаг идёт отдельным `codex exec --ephemeral` в пустой папке только для чтения, команды выполняет NoteAI во временной базе. Проверки сравнивают ответ с журналом и записями. Лимит подписки общий с обычной работой, поэтому запускайте по одному процессу и только нужные сценарии. Подписка показывает поведение, но не цену и не попадание в кеш.

Платный API включается только явно: `--scenarios <имена> --confirm-paid`. Сначала согласуйте фразы и цену. Протоколы пишутся в `.data/eval/`.
