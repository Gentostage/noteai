#!/bin/bash
# release.sh <снимок> <метка>: копия базы, миграции, замена сборки, запуск
set -euo pipefail
source "$(dirname "$0")/../../noteai-verify/scripts/lib.sh"
snapshot=${1:-}; label=${2:-}
[ -f "$snapshot/.output/server/index.mjs" ] || fail "Нет сборки в снимке"
[[ $label =~ ^[a-z0-9-]+$ ]] || fail "Метка: латиница, цифры, дефис"
previous=$root/.data/run.before-$label
[ ! -e "$previous" ] || fail "Метка уже использована"
umask 077
count() { pg "psql -U \"\$POSTGRES_USER\" -d noteai -Atc \"$1\""; }
[ "$(count "select count(*) from app.messages where status = 'processing'")" = 0 ] || fail "Идёт обработка сообщения"
before=$(count 'select count(*) from app.messages')
systemctl --user stop noteai 2>/dev/null || true
ss -ltn | grep -q ':3000 ' && fail "Порт 3000 занят другим процессом"
mkdir -p "$root/.data/backups"
backup=$root/.data/backups/noteai-$(date +%F-%H%M%S)-before-$label.dump
pg 'pg_dump -U "$POSTGRES_USER" -Fc noteai' > "$backup"
[ -s "$backup" ] || fail "Копия базы пуста, выкладка остановлена. Приложение остановлено, запусти start.sh"
url=$(database_url '')
(cd "$snapshot" && DATABASE_URL=$url npx drizzle-kit migrate) > "$snapshot/release.log" 2>&1 \
  || fail "Ошибка миграции: $snapshot/release.log. Приложение остановлено, старая сборка на месте"
[ ! -d "$root/.data/run" ] || mv "$root/.data/run" "$previous"
cp -r "$snapshot/.output" "$root/.data/run"
echo "--- $(date -Is) старт $label" >> "$root/.data/run.log"
"$(dirname "$0")/start.sh"
echo "Сообщений до и после: $before, $(count 'select count(*) from app.messages')"
echo "Копия базы: $backup"
