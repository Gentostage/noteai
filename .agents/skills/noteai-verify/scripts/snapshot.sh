#!/bin/bash
# snapshot.sh <метка> [коммит]: снимок рабочей папки или коммита и production-сборка
set -euo pipefail
source "$(dirname "$0")/lib.sh"
[[ ${1:-} =~ ^[a-z0-9-]+$ ]] || fail "Метка: латиница, цифры, дефис"
target=$snapshots/$1
[ ! -e "$target" ] || fail "Снимок уже есть: $target"
mkdir -p "$target"
if [ -n "${2:-}" ]; then
  git -C "$root" archive "$2" | tar x -C "$target"
else
  rsync -a --exclude node_modules --exclude .data --exclude .nuxt --exclude .output --exclude .git --exclude .env "$root/" "$target/"
fi
ln -s "$root/node_modules" "$target/node_modules"
cd "$target"
npx nuxt prepare > prepare.log 2>&1 || fail "Ошибка подготовки: $target/prepare.log"
npm run build > build.log 2>&1 || fail "Ошибка сборки: $target/build.log"
echo "$target"
