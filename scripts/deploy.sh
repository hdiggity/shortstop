#!/bin/sh
# Deploy the Worker and the site. The deploy token is read from .env and handed to
# wrangler in its environment; it is never printed and never sent to the Worker.
#   scripts/deploy.sh             check, then deploy
#   scripts/deploy.sh --dry-run   check and build the bundle, deploy nothing
set -eu
cd "$(dirname "$0")/.."
ENV_FILE=".env"
value_of() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1; }

dry=""
[ "${1:-}" = "--dry-run" ] && dry="--dry-run"

node scripts/sources.mjs validate >/dev/null || { echo "a source manifest fails the schema: node scripts/sources.mjs validate" >&2; exit 1; }
node scripts/sources.mjs index >/dev/null
node scripts/check-commit.mjs --all >/dev/null || { echo "the secret check fails: node scripts/check-commit.mjs --all" >&2; exit 1; }
npm test --silent >/dev/null 2>&1 || { echo "tests fail: npm test" >&2; exit 1; }

if [ -n "$dry" ]; then
  WRANGLER_SEND_METRICS=false npx --no-install wrangler deploy --dry-run
  exit 0
fi

[ -f "$ENV_FILE" ] || { echo "no $ENV_FILE: scripts/secret.sh set CLOUDFLARE_API_TOKEN" >&2; exit 1; }
sh scripts/secret.sh check >/dev/null || { sh scripts/secret.sh check; exit 1; }
token="$(value_of CLOUDFLARE_API_TOKEN)"
[ -n "$token" ] || { echo "CLOUDFLARE_API_TOKEN is not set: scripts/secret.sh set CLOUDFLARE_API_TOKEN" >&2; exit 1; }
account="$(value_of CLOUDFLARE_ACCOUNT_ID)"

if [ -n "$account" ]; then
  CLOUDFLARE_API_TOKEN="$token" CLOUDFLARE_ACCOUNT_ID="$account" WRANGLER_SEND_METRICS=false npx --no-install wrangler deploy
else
  CLOUDFLARE_API_TOKEN="$token" WRANGLER_SEND_METRICS=false npx --no-install wrangler deploy
fi
