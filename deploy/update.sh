#!/usr/bin/env bash
# Builds, backs up, starts, checks, and goes back to the previous version when the check fails.
set -euo pipefail
cd "$(dirname "$0")"
for f in .env pyra.env secrets/database_url; do
  [ -s "$f" ] || { echo "missing deploy/$f. Run init-secrets.sh and copy the two examples first."; exit 1; }
done
grep -q '^TRADING_ENABLED=false' pyra.env || { echo "TRADING_ENABLED is not false in pyra.env. Nothing was started."; exit 1; }
grep -q '^PYRA_NETWORK=testnet' pyra.env || { echo "PYRA_NETWORK is not testnet in pyra.env. Nothing was started."; exit 1; }
tag="$(date -u +%Y%m%d%H%M%S)"
last="$(cat .current 2>/dev/null || true)"
export PYRA_TAG="$tag"
docker compose build --pull
if [ -n "$last" ] && docker compose ps --status running --services | grep -qx worker; then
  docker compose exec -T worker npm run -s backup
fi
docker compose up -d --remove-orphans
check='fetch("http://127.0.0.1:8787/api/health/deep").then(async (r) => { const j = await r.json(), p0 = j.problems.filter((p) => p.severity === "P0"); if (p0.length) console.error(JSON.stringify(p0)); process.exit(p0.length ? 1 : 0); }, () => process.exit(1))'
for _ in $(seq 1 60); do
  if docker compose exec -T api node -e "$check" 2>/dev/null; then
    echo "$tag" > .current
    echo "running $tag"
    docker image prune -f --filter "until=720h" >/dev/null
    exit 0
  fi
  sleep 5
done
echo "The new version is not healthy."
docker compose logs --tail 60 api worker
if [ -n "$last" ]; then
  # Migrations only add, so the previous version runs on the newer tables.
  echo "Going back to $last."
  PYRA_TAG="$last" docker compose up -d
fi
exit 1
