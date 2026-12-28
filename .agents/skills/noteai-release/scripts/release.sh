#!/bin/bash
# release.sh <снимок> <метка>: копия баз и файлов, миграции, замена сборки, запуск
set -euo pipefail
source "$(dirname "$0")/../../noteai-verify/scripts/lib.sh"
snapshot=${1:-}; label=${2:-}
[ -f "$snapshot/.output/server/index.mjs" ] && [ -d "$snapshot/drizzle" ] || fail "Нет сборки в снимке"
[[ $label =~ ^[a-z0-9-]+$ ]] || fail "Метка: латиница, цифры, дефис"
previous=$root/.data/run.before-$label
[ ! -e "$previous" ] || fail "Метка уже использована"
umask 077
query() { pg "psql -U \"\$POSTGRES_USER\" -d $1 -Atc \"$2\""; }
databases=$(query postgres "select datname from pg_database where datname in ('noteai','noteai_accounts') or datname ~ '^noteai_user_[0-9a-f]{32}\$' order by 1")
[ ! -d "$root/.data/run" ] || [ "$(query noteai "select count(*) from app.messages where status = 'processing'")" = 0 ] || fail "Идёт обработка сообщения"
before=$(query noteai 'select count(*) from app.messages')
systemctl --user stop noteai 2>/dev/null || true
ss -ltn | grep -q ':3000 ' && fail "Порт 3000 занят другим процессом"
backup=$root/.data/backups/noteai-$(date +%F-%H%M%S)-before-$label
mkdir -p "$backup"
pg 'pg_dumpall -U "$POSTGRES_USER" --roles-only' > "$backup/roles.sql"
for database in $databases; do
  pg "pg_dump -U \"\$POSTGRES_USER\" -Fc $database" > "$backup/$database.dump" < /dev/null
  [ -s "$backup/$database.dump" ] || fail "Копия $database пуста, выкладка остановлена. Приложение остановлено, запусти start.sh"
done
[ ! -d "$root/.data/files" ] || cp -r "$root/.data/files" "$backup/files"
url=$(database_url '')
(cd "$snapshot" && DATABASE_URL=$url DOTENV_CONFIG_PATH="$root/.env" NOTEAI_FILES_DIR="$root/.data/files" NOTEAI_MIGRATIONS_DIR="$snapshot/drizzle" npm run --silent db:migrate) \
  > "$snapshot/release.log" 2>&1 \
  || fail "Ошибка миграции: $snapshot/release.log. Приложение остановлено, старая сборка на месте"
[ ! -d "$root/.data/run" ] || mv "$root/.data/run" "$previous"
cp -r "$snapshot/.output" "$root/.data/run"
cp -r "$snapshot/drizzle" "$root/.data/run/drizzle"
echo "--- $(date -Is) старт $label" >> "$root/.data/run.log"
"$(dirname "$0")/start.sh"
echo "Сообщений до и после: $before, $(query noteai 'select count(*) from app.messages')"
echo "Копия: $backup"
