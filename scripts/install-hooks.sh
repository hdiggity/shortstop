#!/bin/sh
# install-hooks.sh: make git run scripts/check-commit.mjs before every commit in this clone.
# A machine's own extra checks can live in .git/hooks/pre-commit.local, which runs afterwards.
set -eu
root=$(git rev-parse --show-toplevel)
hook="$root/.git/hooks/pre-commit"
mkdir -p "$root/.git/hooks"
cat > "$hook" <<'HOOK'
#!/bin/sh
# Installed by scripts/install-hooks.sh. Refuses a commit that would publish a secret.
root=$(git rev-parse --show-toplevel) || exit 1
cd "$root" || exit 1
node scripts/check-commit.mjs || exit 1
if [ -x "$root/.git/hooks/pre-commit.local" ]; then "$root/.git/hooks/pre-commit.local" || exit 1; fi
exit 0
HOOK
chmod +x "$hook"
echo "installed $hook"
