#!/bin/bash
# copy.sh noteai_check_<метка> <снимок> <порт>: копия рабочей базы и файлов, запуск снимка на ней.
# У копии свой реестр пользователей. Ключ модели выключен, для разрешённой проверки задай NOTEAI_CHECK_KEY=1.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
name=${1:-}; snapshot=${2:-}; port=${3:-}
check_name "$name"
[ -d "$snapshot/.output" ] || fail "Нет сборки в снимке"
[[ $port =~ ^[0-9]+$ && $port != 3000 ]] || fail "Нужен свободный порт, не 3000"
ss -ltn | grep -q ":$port " && fail "Порт $port занят"
umask 077
pg "createdb -U \"\$POSTGRES_USER\" $name && pg_dump -U \"\$POSTGRES_USER\" -Fc noteai | pg_restore -U \"\$POSTGRES_USER\" --no-owner --no-acl -d $name"
mkdir "$snapshots/$name-files"
[ ! -d "$root/.data/files" ] || cp -r "$root/.data/files/." "$snapshots/$name-files/"
DATABASE_URL=$(database_url "$name")
export DATABASE_URL NOTEAI_ACCOUNTS_URL= NOTEAI_TRUSTED_PROXY= NOTEAI_FILES_DIR=$snapshots/$name-files NOTEAI_MIGRATIONS_DIR=$snapshot/drizzle
export NOTEAI_SECRET=${NOTEAI_SECRET:-check-only-secret-0123456789abcdef}
[ "${NOTEAI_CHECK_KEY:-0}" = 1 ] || export OPENAI_API_KEY=
cd "$snapshot"
npm run --silent db:migrate > migrate.log 2>&1 || fail "Ошибка миграции: $snapshot/migrate.log"
NOTEAI_LOCAL_ACCESS=1 HOST=127.0.0.1 NITRO_HOST=127.0.0.1 PORT=$port \
  setsid nohup node --env-file="$root/.env" .output/server/index.mjs > "$snapshots/$name.log" 2>&1 < /dev/null &
echo "$! $(pwd -P)" > "$snapshots/$name.pid"
for _ in $(seq 40); do
  curl --noproxy '*' -fs "localhost:$port/api/health" && { echo; exit 0; }
  sleep 0.5
done
fail "Не запустилось: $snapshots/$name.log"
