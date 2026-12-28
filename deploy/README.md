# Выкладка на сервер

Нужны Docker с Compose, git и домен, который ведёт на сервер. Наружу открыты порты 80 и 443, сертификат получает Caddy.

```sh
mkdir -p /opt/noteai && cd /opt/noteai
git clone https://github.com/Gentostage/noteai.git src
install -m 600 src/deploy/env.example .env   # заполнить
src/deploy/deploy.sh                         # последняя версия main
```

Для `POSTGRES_PASSWORD` и `NOTEAI_SECRET` подойдёт `openssl rand -hex 32`. Пароль базы и `NOTEAI_SECRET` после первого запуска не меняйте и сохраните отдельно от сервера: секретом зашифрованы личные ключи пользователей.

`deploy.sh` собирает образ, останавливает приложение, сохраняет реестр, роли и базы всех пользователей в `backups`, применяет миграции и ждёт готовности. Если новая версия не запустилась, возвращается прежняя. Базу скрипт сам назад не откатывает, копия лежит в `backups`. Хранятся пять последних копий, вложения в них не входят. Другую версию можно указать коммитом из `main`: `deploy.sh 1a2b3c4`.

Задать пароль администратора, без него войти нельзя:

```sh
cd /opt/noteai
NOTEAI_VERSION=$(cat version) docker compose --env-file .env -f src/deploy/compose.yaml run --rm tools password
```

Вход по имени из `NOTEAI_ADMIN_NAME`. Остальных пользователей администратор приглашает в профиле.

## Через GitHub

Отправка кода в `main` запускает `.github/workflows/deploy.yml`: типы, линтер и тесты, затем выкладка этого коммита. Тесты интерфейса идут рядом и пока выкладку не задерживают. Если что-то не прошло, сервер остаётся на прежней версии. Изменения только в документах выкладку не запускают. Повторить или вернуть прошлую версию: вкладка Actions, нужный запуск, Re-run all jobs.

Настройка один раз. На сервере в `/root/.ssh/authorized_keys` добавить открытый ключ, которому разрешена одна команда:

```
restrict,command="/opt/noteai/src/deploy/ci.sh" ssh-ed25519 AAAA… github-deploy
```

В GitHub завести окружение `production` только для ветки `main` и секреты в нём: `DEPLOY_KEY` закрытый ключ, `DEPLOY_HOST` адрес, `DEPLOY_KNOWN_HOSTS` строка из `ssh-keyscan -t ed25519`, сверенная с ключом сервера.
