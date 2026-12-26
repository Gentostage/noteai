#!/bin/bash
# cleanup.sh noteai_check_<метка>: остановить копию и удалить её базу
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
    for _ in $(seq 20); do [ -d "/proc/$pid" ] || break; sleep 0.5; done
  fi
  rm -f "$pidfile"
fi
pg "dropdb -U \"\$POSTGRES_USER\" --if-exists $name"
echo "Удалено: $name"
