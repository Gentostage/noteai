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
