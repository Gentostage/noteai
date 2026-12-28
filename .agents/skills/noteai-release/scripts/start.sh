#!/bin/bash
# start.sh: запустить базу и рабочее приложение отдельной службой пользователя
set -euo pipefail
source "$(dirname "$0")/../../noteai-verify/scripts/lib.sh"
systemctl --user is-active -q noteai && { echo "Уже работает"; exit 0; }
[ -f "$root/.data/run/server/index.mjs" ] || fail "Нет рабочей сборки в .data/run"
docker start "$container" > /dev/null
for _ in $(seq 30); do pg 'pg_isready -q -U "$POSTGRES_USER"' && break; sleep 1; done
systemctl --user reset-failed noteai 2>/dev/null || true
systemd-run --user --unit=noteai --collect -p Restart=always -p RestartSec=2 -p WorkingDirectory="$root" \
  -p TimeoutStopSec=330 -p StandardOutput=append:"$root/.data/run.log" -p StandardError=append:"$root/.data/run.log" \
  -E HOST=127.0.0.1 -E NITRO_HOST=127.0.0.1 -E PORT=3000 -E NODE_ENV=production -E NOTEAI_LOCAL_ACCESS=1 \
  -E NOTEAI_MIGRATIONS_DIR="$root/.data/run/drizzle" \
  "$(readlink -f "$(command -v node)")" --env-file="$root/.env" "$root/.data/run/server/index.mjs"
for _ in $(seq 60); do
  curl --noproxy '*' -fs localhost:3000/api/health && { echo; exit 0; }
  sleep 0.5
done
fail "Не запустилось, смотри .data/run.log"
