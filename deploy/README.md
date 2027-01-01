# Выкладка на сервер

Нужны Docker с Compose и Buildx, git, `timeout` из coreutils и домен, который ведёт на сервер. Наружу открыты порты 80 и 443, сертификат получает Caddy.

```sh
mkdir -p /opt/noteai && cd /opt/noteai
git clone https://github.com/Gentostage/noteai.git src
install -m 600 src/deploy/env.example .env   # заполнить
src/deploy/deploy.sh                         # последняя версия main
```

Для `POSTGRES_PASSWORD` и `NOTEAI_SECRET` подойдёт `openssl rand -hex 32`. Пароль базы и `NOTEAI_SECRET` после первого запуска не меняйте и сохраните отдельно от сервера: секретом зашифрованы личные ключи пользователей.

Перед сборкой скрипт отводит до трёх минут на обновление `mirror.gcr.io/library/node:24-slim`. Если зеркало недоступно, встроенный сборщик Docker берёт предыдущую локальную копию с этой меткой. Уборка версий NoteAI её сохраняет. Если копии ещё нет, скрипт завершает работу до остановки приложения. Когда зеркало снова доступно, повторите выкладку. Для установки зависимостей без кеша по-прежнему нужен доступ к npm.

`deploy.sh` собирает образ, останавливает приложение, сохраняет копию, применяет миграции и ждёт готовности. Если новая версия не запустилась, возвращается прежняя. Базу скрипт сам назад не откатывает. Другую версию можно указать коммитом из `main`: `deploy.sh 1a2b3c4`.

Задать пароль администратора, без него войти нельзя:

```sh
cd /opt/noteai
NOTEAI_VERSION=$(cat version) docker compose --env-file .env -f src/deploy/compose.yaml run --rm tools password
```

Вход по имени из `NOTEAI_ADMIN_NAME`. Остальных пользователей администратор приглашает в профиле.

## Копии

`backup.sh` складывает в `backups/<время>-<метка>` реестр, роли, базы всех пользователей и вложения. Неизменившиеся вложения место повторно не занимают. Хранятся пять копий перед выкладкой и четырнадцать ежедневных. Ежедневные включает таймер, один раз:

```sh
install -m 644 /opt/noteai/src/deploy/noteai-backup.{service,timer} /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now noteai-backup.timer
systemctl start noteai-backup.service   # проверить сразу
```

Копии лежат на том же сервере и от его потери не спасают. Внутри личные данные без шифрования.

Вернуть копию, всё записанное после неё пропадёт:

```sh
cd /opt/noteai && copy=backups/2026-01-31-043000-daily
dc() { NOTEAI_VERSION=$(cat version) docker compose --env-file .env -f src/deploy/compose.yaml "$@"; }
dc stop app
gzip -dc $copy/databases.sql.gz | dc exec -T postgres psql -qU noteai -d postgres
dc run --rm --no-deps -v "$PWD/$copy/files:/from:ro" --user root --entrypoint sh app -c 'cp -a /from/. /data/files/ && chown -R node:node /data/files'
dc up -d --wait app
```

Ошибки о роли `noteai` ожидаемы: под ней идёт восстановление.

## Через GitHub

Отправка кода в `main` запускает `.github/workflows/deploy.yml`: типы, линтер, тесты сервера и интерфейса, затем выкладка этого коммита. При сбое в интерфейсе трассы лежат в файлах запуска. Если что-то не прошло, сервер остаётся на прежней версии. Изменения статей в `docs/help/`, карты `docs/roadmap.json`, лендинга `docs/index.html`, страницы архитектуры `docs/site/architecture.html` и их стилей, скриптов, значка и шрифтов запускают проверку и выкладку. В образ попадают только нужные страницы и файлы сайта. Остальные изменения только в документах её пропускают. Повторить или вернуть прошлую версию: вкладка Actions, нужный запуск, Re-run all jobs.

Настройка один раз. На сервере в `/root/.ssh/authorized_keys` добавить открытый ключ, которому разрешена одна команда:

```
restrict,command="/opt/noteai/src/deploy/ci.sh" ssh-ed25519 AAAA… github-deploy
```

В GitHub завести окружение `production` только для ветки `main` и секреты в нём: `DEPLOY_KEY` закрытый ключ, `DEPLOY_HOST` адрес, `DEPLOY_KNOWN_HOSTS` строка из `ssh-keyscan -t ed25519`, сверенная с ключом сервера.
