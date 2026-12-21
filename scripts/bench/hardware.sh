#!/usr/bin/env bash
# Prints the machine / runtime / database facts every benchmark result must be read against.
cd "$(dirname "$0")/../.."
[ -f .env ] && set -a && . ./.env && set +a
echo "date:     $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "os:       $(uname -srm)"
if [ "$(uname)" = Darwin ]; then
  echo "cpu:      $(sysctl -n machdep.cpu.brand_string) ($(sysctl -n hw.physicalcpu) physical / $(sysctl -n hw.ncpu) logical cores)"
  echo "ram:      $(( $(sysctl -n hw.memsize) / 1024 / 1024 / 1024 )) GiB"
  echo "macos:    $(sw_vers -productVersion)"
else
  echo "cpu:      $(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2 | xargs) ($(nproc) cores)"
  echo "ram:      $(free -g | awk '/Mem:/{print $2}') GiB"
fi
echo "node:     $(node -v)"
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  echo "docker:   $(docker info --format '{{.ServerVersion}} cpus={{.NCPU}} mem={{.MemTotal}}')"
else
  echo "docker:   not available (benchmarks ran on the host: api + worker as node processes)"
fi
URL=${DATABASE_URL:-postgres://postgres:postgres@localhost:5432/bulk}
echo "postgres: $(psql "$URL" -Atc 'show server_version')"
echo "postgres settings changed from default (source not default/override):"
psql "$URL" -Atc "SELECT '  ' || name || ' = ' || setting || coalesce(unit, '') || '  (' || source || ')'
                  FROM pg_settings WHERE source NOT IN ('default', 'override') AND name NOT LIKE 'lc_%'
                  ORDER BY name"
echo "key postgres settings:"
psql "$URL" -Atc "SELECT '  ' || name || ' = ' || current_setting(name) FROM unnest(ARRAY[
  'shared_buffers','work_mem','max_wal_size','synchronous_commit','wal_level','max_connections',
  'effective_cache_size','checkpoint_timeout']) AS name"
