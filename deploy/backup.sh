#!/bin/bash
# backup.sh [метка]: копия реестра, ролей, всех баз и файлов в backups/<время>-<метка>.
# Без метки это ежедневная копия, их хранится 14. Копий перед выкладкой хранится 5.
set -euo pipefail
base=${NOTEAI_HOME:-/opt/noteai}; kind=${1:-daily}; project=${NOTEAI_PROJECT:-noteai-server}
[[ $kind =~ ^[a-z0-9-]+$ ]] || { echo "Метка: латиница, цифры, дефис"; exit 2; }
umask 077
mkdir -p "$base/backups"; cd "$base/backups"
exec 8> .lock; flock -w 600 8
if [ "$kind" = daily ]; then keep=14 match='*-daily'; else keep=5 match='*-before-*'; fi
postgres=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=postgres)
[ -n "$postgres" ] || { echo "База не запущена"; exit 1; }

name=$(date +%F-%H%M%S)-$kind; part=.part-$name
trap 'rm -rf "$part"' EXIT
mkdir "$part"
docker exec "$postgres" pg_dumpall -U noteai --clean --if-exists | gzip > "$part/databases.sql.gz"
[ "$(gzip -dc "$part/databases.sql.gz" | tail -5 | grep -c 'cluster dump complete')" = 1 ] || { echo "Копия базы неполная"; exit 1; }

# Файл под своим именем не меняется. Уже сохранённые берём жёсткой ссылкой, места они не занимают.
# Папка .restore это временные копии восстановления, у них свой срок.
last=$(find . -mindepth 1 -maxdepth 1 -type d -name '2*' | sort | tail -1)
if docker volume inspect "${project}_files" > /dev/null 2>&1; then
  docker run --rm --network none -v "${project}_files:/from:ro" -v "$PWD:/to" --entrypoint sh \
    -e last="$last" -e part="$part" -e owner="$(id -u):$(id -g)" "$(docker inspect -f '{{.Image}}' "$postgres")" -euc '
      mkdir "/to/$part/files"
      cd /from; [ -d files ] || exit 0; cd files
      find . -name .restore -prune -o -type f -print | while IFS= read -r file; do
        mkdir -p "/to/$part/files/${file%/*}"
        ln "/to/$last/files/$file" "/to/$part/files/$file" 2>/dev/null || cp -p "$file" "/to/$part/files/$file" || [ ! -e "$file" ]
      done
      chown -R "$owner" "/to/$part/files"'
fi
mv "$part" "$name"
find . -mindepth 1 -maxdepth 1 -type d -name "$match" ! -name '.*' | sort -r | tail -n +$((keep + 1)) | xargs -r rm -r --
echo "$base/backups/$name"
