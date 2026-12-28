#!/bin/bash
# deploy.sh [коммит]: собрать версию, сохранить базу, обновить, при неудаче вернуть прежнюю.
# Папка на сервере: src (код), .env, version, backups.
set -euo pipefail
base=${NOTEAI_HOME:-/opt/noteai}; src=$base/src; ref=${1:-origin/main}
exec 9> "$base/deploy.lock"; flock -n 9 || { echo "Выкладка уже идёт"; exit 1; }
umask 077
git -C "$src" fetch -q origin main
version=$(git -C "$src" rev-parse --short=12 "$ref^{commit}")
git -C "$src" merge-base --is-ancestor "$version" origin/main || { echo "Коммита нет в main"; exit 1; }
(umask 022; git -C "$src" checkout -q --detach "$version")
previous=$(cat "$base/version" 2>/dev/null || true)
dc() { NOTEAI_VERSION=$1 docker compose --env-file "$base/.env" -f "$src/deploy/compose.yaml" "${@:2}"; }

docker build -q -f "$src/deploy/Dockerfile" --target tools -t "noteai-tools:$version" "$src"
docker build -q -f "$src/deploy/Dockerfile" --target app -t "noteai:$version" "$src"

dc "$version" up -d --wait postgres
mkdir -p "$base/backups"
[ -z "$previous" ] || dc "$previous" stop app
backup=$base/backups/$(date +%F-%H%M%S)-before-$version.sql.gz
dc "$version" exec -T postgres pg_dumpall -U noteai | gzip > "$backup"
[ "$(gzip -dc "$backup" | tail -5 | grep -c 'cluster dump complete')" = 1 ] || { echo "Копия базы неполная"; [ -z "$previous" ] || dc "$previous" up -d app; exit 1; }

if dc "$version" run --rm tools db:migrate && dc "$version" up -d --wait --remove-orphans app caddy; then
  echo "$version" > "$base/version"
  echo "Работает $version, копия $backup"
else
  dc "$version" logs --tail 40 app || true
  if [ -n "$previous" ]; then dc "$previous" up -d --wait app && echo "Возвращена $previous. Копия базы: $backup"; fi
  exit 1
fi
# Оставляем пять копий и образы двух версий.
ls -1t "$base"/backups/*.sql.gz | tail -n +6 | xargs -r rm --
docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^noteai(-tools)?:' | grep -vE ":($version|${previous:-$version})$" | xargs -r docker rmi > /dev/null || true
docker builder prune -f --filter until=168h > /dev/null
