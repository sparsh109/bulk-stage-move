#!/usr/bin/env bash
# One-time local bootstrap. Idempotent: safe to re-run.
set -euo pipefail
cd "$(dirname "$0")/.."

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

# ── 1. Node >= 20 ───────────────────────────────────────────────────────────
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 20+ is required but was not found. Install it (e.g. https://nodejs.org or 'brew install node@20') and re-run." >&2
  exit 1
fi
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "Node.js 20+ is required (found $(node -v))." >&2
  exit 1
fi

# ── 2. Dependencies ─────────────────────────────────────────────────────────
say "Installing dependencies"
if [ -f package-lock.json ]; then npm ci; else npm install; fi

# ── 3. Resolve a database ───────────────────────────────────────────────────
db_answers() { psql "$1" -Atqc 'SELECT 1' >/dev/null 2>&1; }

# The server behind a database URL answers (via its `postgres` maintenance database), even if the database is gone.
server_answers() { db_answers "${1%/*}/postgres"; }

# Create the database named in a URL on its server if it does not exist yet (e.g. after a dropdb).
ensure_db() {
  local base="${1%/*}" name="${1##*/}"
  name="${name%%\?*}"
  if ! psql "$base/postgres" -Atqc "SELECT 1 FROM pg_database WHERE datname = '$name'" | grep -q 1; then
    psql "$base/postgres" -qc "CREATE DATABASE \"$name\"" && echo "created database $name"
  fi
}

# Something already listens on this host port (e.g. a local PostgreSQL on 5432).
port_in_use() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1 || pg_isready -h localhost -p "$1" >/dev/null 2>&1; }

env_value() { grep -E "^$1=" .env 2>/dev/null | head -1 | cut -d= -f2-; }

write_env() { # $1 = base url without db name
  cat > .env <<EOF
DATABASE_URL=$1/bulk
TEST_DATABASE_URL=$1/bulk_test
EOF
  echo "wrote .env (DATABASE_URL=$1/bulk)"
}

say "Resolving PostgreSQL"
EXISTING_URL=$(env_value DATABASE_URL || true)
PG_PORT=${PG_HOST_PORT:-5432}
DOCKER_OK=""
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then DOCKER_OK=1; fi
if [ -n "${EXISTING_URL}" ] && command -v psql >/dev/null 2>&1 && server_answers "$EXISTING_URL"; then
  echo "using the server from the existing .env DATABASE_URL"
  if [ -z "$(env_value TEST_DATABASE_URL || true)" ]; then
    echo "TEST_DATABASE_URL=${EXISTING_URL%/*}/bulk_test" >> .env
  fi
  ensure_db "$(env_value DATABASE_URL)"
  ensure_db "$(env_value TEST_DATABASE_URL)"
elif [ -n "$DOCKER_OK" ] && ! port_in_use "$PG_PORT"; then
  echo "starting postgres via docker compose on host port $PG_PORT"
  PG_HOST_PORT=$PG_PORT docker compose up -d postgres
  for _ in $(seq 1 60); do
    if docker compose exec -T postgres pg_isready -U postgres >/dev/null 2>&1; then break; fi
    sleep 1
  done
  write_env "postgres://postgres:postgres@localhost:$PG_PORT"
elif command -v psql >/dev/null 2>&1 && pg_isready -h localhost -p 5432 >/dev/null 2>&1; then
  [ -n "$DOCKER_OK" ] && echo "host port $PG_PORT is in use, so not starting Docker postgres (set PG_HOST_PORT to use another port)"
  echo "using local postgres on localhost:5432 as $USER"
  createdb -h localhost bulk 2>/dev/null || true
  createdb -h localhost bulk_test 2>/dev/null || true
  write_env "postgres://$USER@localhost:5432"
else
  cat >&2 <<'EOF'
No PostgreSQL found. Install one of:
  - Docker Desktop, then re-run (postgres starts via docker compose), or
  - macOS:  brew install postgresql@16 && brew services start postgresql@16
  - Debian/Ubuntu: sudo apt-get install postgresql-16 && sudo -u postgres createuser -s "$USER"
EOF
  exit 1
fi

for db in "$(env_value DATABASE_URL)" "$(env_value TEST_DATABASE_URL)"; do
  db_answers "$db" || { echo "database not reachable: $db" >&2; exit 1; }
done
echo "databases reachable"

# ── 4. Resolve Redis (BullMQ dispatch) ──────────────────────────────────────
# Dev uses logical DB 1 and tests DB 2, so a Redis that already holds other data (DB 0) is never touched:
# the project only ever obliterates its own queue keys, never FLUSHDB.
set_env() { # $1 = key, $2 = value: replace or append in .env
  if grep -qE "^$1=" .env 2>/dev/null; then
    local tmp; tmp=$(mktemp); grep -vE "^$1=" .env > "$tmp"; cat "$tmp" > .env; rm -f "$tmp"
  fi
  echo "$1=$2" >> .env
}
# PING through ioredis (installed above), so redis-cli is not required.
redis_answers() {
  node -e '
    const { Redis } = require("ioredis");
    const r = new Redis(process.argv[1], { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null, connectTimeout: 1500 });
    r.connect().then(() => r.ping()).then((p) => { r.disconnect(); process.exit(p === "PONG" ? 0 : 1); }, () => process.exit(1));
  ' "$1" >/dev/null 2>&1
}

say "Resolving Redis"
REDIS_PORT=${REDIS_HOST_PORT:-6379}
EXISTING_REDIS=$(env_value REDIS_URL || true)
if [ -n "$EXISTING_REDIS" ] && redis_answers "$EXISTING_REDIS"; then
  echo "using the Redis from the existing .env REDIS_URL"
  [ -n "$(env_value TEST_REDIS_URL || true)" ] || set_env TEST_REDIS_URL "${EXISTING_REDIS%/*}/2"
elif redis_answers "redis://localhost:$REDIS_PORT"; then
  echo "using the Redis already running on localhost:$REDIS_PORT (logical DB 1 for dev, 2 for tests)"
  set_env REDIS_URL "redis://localhost:$REDIS_PORT/1"
  set_env TEST_REDIS_URL "redis://localhost:$REDIS_PORT/2"
elif [ -n "$DOCKER_OK" ] && ! lsof -nP -iTCP:"$REDIS_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "starting redis via docker compose on host port $REDIS_PORT"
  REDIS_HOST_PORT=$REDIS_PORT docker compose up -d redis
  for _ in $(seq 1 30); do
    if redis_answers "redis://localhost:$REDIS_PORT"; then break; fi
    sleep 1
  done
  set_env REDIS_URL "redis://localhost:$REDIS_PORT/1"
  set_env TEST_REDIS_URL "redis://localhost:$REDIS_PORT/2"
else
  cat >&2 <<'EOF'
No Redis found. Install one of:
  - Docker Desktop (or Colima), then re-run (redis starts via docker compose), or
  - macOS:  brew install redis && brew services start redis
  - Debian/Ubuntu: sudo apt-get install redis-server
Or set REDIS_HOST_PORT if your Redis listens on another port.
EOF
  exit 1
fi
redis_answers "$(env_value REDIS_URL)" || { echo "redis not reachable: $(env_value REDIS_URL)" >&2; exit 1; }
echo "redis reachable"

# ── 5. Migrate the app database (the test DB is migrated by Jest global setup) ──
say "Migrating"
npm run --silent migrate

# ── 6. Seed the small dataset ───────────────────────────────────────────────
say "Seeding (small profile)"
npm run --silent seed -- --profile=small --reset

# ── 7. Next steps ───────────────────────────────────────────────────────────
cat <<'EOF2'

Ready. Next:
  npm test                          # full suite against bulk_test
  npm run build
  npm run start:api                 # http://localhost:3000
  npm run start:worker              # in another terminal

  curl -s 'localhost:3000/opportunities?stage=qualified&limit=2' \
       -H 'X-Workspace-Id: 11111111-1111-4111-8111-111111111111'
EOF2
