#!/bin/sh
# Feed logins and keys never enter the repo. They live in .env (mode 600, gitignored)
# on the machine that deploys, and as encrypted secrets on the deployed Worker.
#   scripts/secret.sh set NAME     type a value in, hidden; it is saved to .env
#   scripts/secret.sh list         names only, never values
#   scripts/secret.sh check        .env exists, is mode 600 and is ignored by git
#   scripts/secret.sh push [NAME]  send feed keys to the deployed Worker as secrets
set -eu
cd "$(dirname "$0")/.."
ENV_FILE=".env"
# Used only to deploy, never sent to the Worker: every CLOUDFLARE_* name (the deploy token, the account id, and any
# other Cloudflare credential kept beside them).
deploy_only() { case "$1" in CLOUDFLARE_*) return 0 ;; *) return 1 ;; esac; }
# Made by scripts/deploy.sh straight into the Worker and kept in no file: a copy set here and pushed would replace the
# live key and sign every connected app out.
made_at_deploy() { case "$1" in TOKEN_MAC_KEY) return 0 ;; *) return 1 ;; esac; }

usage() { sed -n '4,7p' "$0" | sed 's/^# *//' >&2; exit 2; }
valid_name() { case "$1" in ''|[0-9]*|*[!A-Z0-9_]*) return 1 ;; *) return 0 ;; esac; }
value_of() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1; }
mode_of() { stat -f '%Lp' "$1" 2>/dev/null || stat -c '%a' "$1"; }

cmd="${1:-}"
case "$cmd" in
  set)
    name="${2:-}"
    valid_name "$name" || { echo "NAME must be UPPER_SNAKE_CASE" >&2; exit 2; }
    made_at_deploy "$name" && { echo "$name is made by scripts/deploy.sh straight into the Worker and kept in no file" >&2; exit 2; }
    [ -t 0 ] || { echo "run this in a terminal: the value is typed in, never passed as an argument" >&2; exit 2; }
    printf '%s (typing is hidden): ' "$name" >&2
    trap 'stty echo' EXIT INT TERM
    stty -echo
    IFS= read -r value
    stty echo
    trap - EXIT INT TERM
    printf '\n' >&2
    [ -n "$value" ] || { echo "empty value, nothing saved" >&2; exit 1; }
    umask 077
    touch "$ENV_FILE"
    tmp="$(mktemp "$ENV_FILE.XXXXXX")"
    grep -v "^$name=" "$ENV_FILE" > "$tmp" || true
    printf '%s=%s\n' "$name" "$value" >> "$tmp"
    mv "$tmp" "$ENV_FILE"
    chmod 600 "$ENV_FILE"
    unset value
    echo "saved $name to $ENV_FILE (mode 600)" >&2
    ;;
  list)
    [ -f "$ENV_FILE" ] || { echo "no $ENV_FILE yet" >&2; exit 0; }
    sed -n 's/^\([A-Z][A-Z0-9_]*\)=.*/\1/p' "$ENV_FILE"
    ;;
  check)
    [ -f "$ENV_FILE" ] || { echo "no $ENV_FILE yet"; exit 0; }
    m="$(mode_of "$ENV_FILE")"
    [ "$m" = "600" ] || { echo "FAIL: $ENV_FILE is mode $m, want 600"; exit 1; }
    git check-ignore -q "$ENV_FILE" || { echo "FAIL: $ENV_FILE is not ignored by git"; exit 1; }
    if git ls-files --error-unmatch "$ENV_FILE" >/dev/null 2>&1; then echo "FAIL: $ENV_FILE is tracked by git"; exit 1; fi
    echo "ok: $ENV_FILE is mode 600, ignored and untracked"
    ;;
  push)
    [ -f "$ENV_FILE" ] || { echo "no $ENV_FILE yet" >&2; exit 1; }
    token="$(value_of CLOUDFLARE_API_TOKEN)"
    [ -n "$token" ] || { echo "CLOUDFLARE_API_TOKEN is not set: scripts/secret.sh set CLOUDFLARE_API_TOKEN" >&2; exit 1; }
    shift
    names="${*:-$(sed -n 's/^\([A-Z][A-Z0-9_]*\)=.*/\1/p' "$ENV_FILE")}"
    for name in $names; do
      deploy_only "$name" && { echo "skip $name: deploy only, never sent to the Worker" >&2; continue; }
      made_at_deploy "$name" && { echo "skip $name: made at deploy, never pushed from a file" >&2; continue; }
      v="$(value_of "$name")"
      [ -n "$v" ] || { echo "skip $name: not in $ENV_FILE" >&2; continue; }
      printf '%s' "$v" | CLOUDFLARE_API_TOKEN="$token" CLOUDFLARE_ACCOUNT_ID="$(value_of CLOUDFLARE_ACCOUNT_ID)" npx --no-install wrangler secret put "$name" >/dev/null
      echo "pushed $name" >&2
    done
    ;;
  *) usage ;;
esac
