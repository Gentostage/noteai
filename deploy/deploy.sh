#!/bin/bash
# deploy.sh [коммит]: собрать версию, сохранить данные, обновить, при неудаче вернуть прежнюю.
# Папка на сервере: src (код), .env, version, backups.
set -euo pipefail
base=${NOTEAI_HOME:-/opt/noteai}; src=$base/src
umask 077
if [ -z "${NOTEAI_CHECKED_OUT:-}" ]; then
  exec 9> "$base/deploy.lock"; flock -n 9 || { echo "Выкладка уже идёт"; exit 1; }
  git -C "$src" fetch -q origin main
  version=$(git -C "$src" rev-parse --short=12 "${1:-origin/main}^{commit}")
  git -C "$src" merge-base --is-ancestor "$version" origin/main || { echo "Коммита нет в main"; exit 1; }
  (umask 022; git -C "$src" checkout -q --detach "$version")
  # Дальше работает скрипт выкладываемой версии. Блокировка остаётся за процессом.
  NOTEAI_CHECKED_OUT=$version exec "$src/deploy/deploy.sh"
fi
version=$NOTEAI_CHECKED_OUT
previous=$(cat "$base/version" 2>/dev/null || true)
# Файл подключён к контейнеру по одному, после обновления кода Caddy видит старый. Метка пересоздаёт контейнер.
CADDYFILE_HASH=$(sha256sum "$src/deploy/Caddyfile" | cut -c1-16); export CADDYFILE_HASH
dc() { NOTEAI_VERSION=$1 docker compose --env-file "$base/.env" -f "$src/deploy/compose.yaml" "${@:2}"; }
restore() { [ -z "$previous" ] || { dc "$previous" up -d --wait app && echo "Возвращена $previous"; }; }

# Один образ для обеих стадий. При сбое pull Docker сохраняет прежнюю метку на этом движке.
dockerfile=$src/deploy/Dockerfile
node_image=$(awk '$1 == "FROM" && $4 == "base" { print $2; exit }' "$dockerfile")
if ! timeout 180 docker pull "$node_image"; then
  if ! docker image inspect "$node_image" >/dev/null 2>&1; then
    echo "Не удалось получить $node_image, локальной копии нет. Выкладка отменена, приложение не останавливали." >&2
    exit 1
  fi
  echo "Зеркало недоступно. Собираю из локальной копии $node_image." >&2
fi
# Встроенный сборщик использует то же хранилище образов, что и pull.
docker build --builder "$(docker context show)" --pull=false -q -f "$dockerfile" -t "noteai:$version" "$src"
dc "$version" up -d --wait postgres
# Начатые ответы модели завершаются, новых записей во время копии и миграций нет.
[ -z "$previous" ] || dc "$previous" stop app
backup=$("$src/deploy/backup.sh" "before-$version") || { echo "Копия не удалась: $backup"; restore; exit 1; }

if dc "$version" run --rm tools db:migrate && dc "$version" up -d --wait --remove-orphans app caddy; then
  echo "$version" > "$base/version"
  echo "Работает $version, копия $backup"
else
  dc "$version" logs --tail 40 app || true
  restore || true
  echo "Копия данных: $backup"
  exit 1
fi

# Остаются образы двух версий. Таймер ежедневной копии ставится один раз, дальше обновляется сам.
docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^noteai(-tools)?:' | grep -vE "^noteai:($version|${previous:-$version})$" | xargs -r docker rmi > /dev/null || true
docker builder prune -f --filter until=72h > /dev/null
if [ "$base" = /opt/noteai ] && [ -f /etc/systemd/system/noteai-backup.timer ]; then
  install -m 644 "$src"/deploy/noteai-backup.{service,timer} /etc/systemd/system/ && systemctl daemon-reload
fi
