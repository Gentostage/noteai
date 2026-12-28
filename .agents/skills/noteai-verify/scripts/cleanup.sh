#!/bin/bash
# cleanup.sh noteai_check_<метка>: остановить копию и удалить её базы, роли и файлы
set -euo pipefail
source "$(dirname "$0")/lib.sh"
name=${1:-}
check_name "$name"
pidfile=$snapshots/$name.pid
if [ -f "$pidfile" ]; then
  read -r pid folder < "$pidfile"
  # Номер процесса мог достаться другой программе. Сверяем папку запуска.
  if [[ $(readlink "/proc/$pid/cwd" 2>/dev/null) == "$folder" ]]; then
    kill "$pid"
    for _ in $(seq 40); do [ -d "/proc/$pid" ] || break; sleep 0.5; done
    [ ! -d "/proc/$pid" ] || kill -9 "$pid"
  fi
  rm -f "$pidfile"
fi
# Имена баз и ролей берём только из реестра этой копии и сверяем с ID.
registry=${name}_accounts; roles=()
if [ "$(pg "psql -U \"\$POSTGRES_USER\" -d postgres -Atc \"select 1 from pg_database where datname='$registry'\"")" = 1 ]; then
  while IFS='|' read -r id admin database role; do
    [ -n "$id" ] || continue
    [ "$role" = "noteai_user_${id//-/}" ] || fail "Неожиданная роль в реестре копии: $role"
    roles+=("$role")
    [ "$admin" = t ] || { [ "$database" = "$role" ] || fail "Неожиданная база: $database"; pg "dropdb -U \"\$POSTGRES_USER\" --if-exists --force $database" < /dev/null; }
  done < <(pg "psql -U \"\$POSTGRES_USER\" -d $registry -Atc 'select id,admin,database_name,role_name from accounts'")
fi
pg "dropdb -U \"\$POSTGRES_USER\" --if-exists --force $name 2>/dev/null; dropdb -U \"\$POSTGRES_USER\" --if-exists --force $registry 2>/dev/null"
for role in "${roles[@]}"; do pg "dropuser -U \"\$POSTGRES_USER\" --if-exists $role"; done
rm -rf "${snapshots:?}/$name-files"
echo "Удалено: $name"
