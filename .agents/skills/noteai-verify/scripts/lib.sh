# Общие функции. Подключается через source.
root=$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
container=${NOTEAI_CONTAINER:-noteai-postgres-1}
snapshots=${TMPDIR:-/tmp}/noteai-check
mkdir -p "$snapshots"

fail() { echo "$1" >&2; exit 1; }
pg() { docker exec "$container" sh -c "$1"; }
check_name() { [[ $1 =~ ^noteai_check_[a-z0-9_]+$ ]] || fail "Имя копии: noteai_check_<метка>"; }
# Адрес базы из .env с другим именем. Не печатать: внутри пароль.
database_url() {
  DB=$1 node --env-file="$root/.env" -e \
    'const u = new URL(process.env.DATABASE_URL); if (process.env.DB) u.pathname = "/" + process.env.DB; process.stdout.write(u.href)'
}
