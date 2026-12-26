# Usage: source openai-accounts-runtime-check.sh SOURCE PI_PACKAGE BUNDLE
set -euo pipefail

source_root=$1
pi_package=$2
bundle=$3
test -f "$bundle/openai-accounts/index.ts"
test -f "$bundle/openai-accounts/node_modules/proper-lockfile/package.json"
test -f "$bundle/openai-accounts/node_modules/proper-lockfile/LICENSE"
test -f "$bundle/openai-accounts/node_modules/graceful-fs/LICENSE"
test -f "$bundle/openai-accounts/node_modules/signal-exit/LICENSE.txt"
test ! -e "$bundle/node_modules/proper-lockfile"

export HOME="$TMPDIR/home"
export PI_CODING_AGENT_DIR="$HOME/agent"
export PI_OFFLINE=1
export NODE_PATH=
mkdir -p "$HOME" "$PI_CODING_AGENT_DIR"
node --test "$source_root/tests/account-managed-auth.test.mjs"
timeout 150s node "$source_root/tests/package-load.mjs" "$pi_package/bin/pi" \
  "$bundle/openai-accounts" "$bundle/openai-usage" --expect accounts '!usage'
mkdir -p "$out"
printf 'Account commands verified in the immutable Pi runtime.\n' >"$out/result"
