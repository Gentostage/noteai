#!/bin/bash
# copy.sh noteai_check_<метка> <снимок> <порт>: копия рабочей базы и запуск снимка на ней
set -euo pipefail
source "$(dirname "$0")/lib.sh"
name=${1:-}; snapshot=${2:-}; port=${3:-}
check_name "$name"
[ -d "$snapshot/.output" ] || fail "Нет сборки в снимке"
[[ $port =~ ^[0-9]+$ && $port != 3000 ]] || fail "Нужен свободный порт, не 3000"
ss -ltn | grep -q ":$port " && fail "Порт $port занят"
umask 077
pg "createdb -U \"\$POSTGRES_USER\" $name && pg_dump -U \"\$POSTGRES_USER\" -Fc noteai | pg_restore -U \"\$POSTGRES_USER\" -d $name"
DATABASE_URL=$(database_url "$name"); export DATABASE_URL
cd "$snapshot"
npx drizzle-kit migrate > migrate.log 2>&1 || fail "Ошибка миграции: $snapshot/migrate.log"
NOTEAI_LOCAL_ACCESS=1 HOST=127.0.0.1 NITRO_HOST=127.0.0.1 PORT=$port \
  setsid nohup node --env-file="$root/.env" .output/server/index.mjs > "$snapshots/$name.log" 2>&1 < /dev/null &
echo "$! $(pwd -P)" > "$snapshots/$name.pid"
for _ in $(seq 20); do
  curl --noproxy '*' -fs "localhost:$port/api/health" && { echo; exit 0; }
  sleep 0.5
done
fail "Не запустилось: $snapshots/$name.log"
