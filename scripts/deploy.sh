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
wr() {
  if [ -n "$account" ]; then
    CLOUDFLARE_API_TOKEN="$token" CLOUDFLARE_ACCOUNT_ID="$account" WRANGLER_SEND_METRICS=false npx --no-install wrangler "$@"
  else
    CLOUDFLARE_API_TOKEN="$token" WRANGLER_SEND_METRICS=false npx --no-install wrangler "$@"
  fi
}

# The key that signs sign-in tokens is made once, here, straight into the Worker: random bytes through a pipe, never
# printed and kept in no file. Losing it only signs every app out, so it is made only when the Worker's own list says
# it is missing, never when the list cannot be read, and before the code that needs it goes live.
if grep -rqs TOKEN_MAC_KEY worker/src; then
  listed="$(wr secret list 2>/dev/null)" || { echo "could not list the Worker's secrets; nothing deployed" >&2; exit 1; }
  has="$(printf '%s' "$listed" | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const names = JSON.parse(s.slice(s.indexOf("["))).map((x) => x.name);
      process.stdout.write(names.includes("TOKEN_MAC_KEY") ? "yes" : "no");
    });')" || { echo "could not read the Worker's secret names; nothing deployed" >&2; exit 1; }
  if [ "$has" = "no" ]; then
    openssl rand -base64 32 | tr -d '\n' | wr secret put TOKEN_MAC_KEY >/dev/null
    echo "made TOKEN_MAC_KEY in the Worker" >&2
  fi
fi

wr deploy
