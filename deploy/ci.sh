#!/bin/bash
# Единственное, что может запустить ключ GitHub на сервере. На входе полный номер коммита.
# Журнал выкладки в GitHub виден всем, поэтому подробности остаются на сервере.
set -euo pipefail
base=${NOTEAI_HOME:-/opt/noteai}; ref=${SSH_ORIGINAL_COMMAND:-}
[[ $ref =~ ^[0-9a-f]{40}$ ]] || { echo "Нужен номер коммита"; exit 2; }
umask 077
log=$base/deploy.log
# Отдельный сеанс: обрыв связи не прерывает начатую выкладку.
setsid "$base/src/deploy/deploy.sh" "$ref" > "$log" 2>&1 < /dev/null &
job=$!
while kill -0 "$job" 2>/dev/null; do echo "Идёт выкладка"; sleep 10; done
if wait "$job"; then echo "Готово: ${ref:0:12}"; else echo "Выкладка не удалась. Подробности на сервере: $log"; exit 1; fi
