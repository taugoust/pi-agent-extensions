# Usage: source openai-accounts-runtime-check.sh SOURCE PI_PACKAGE BUNDLE
set -euo pipefail

source_root=$1
pi_package=$2
bundle=$3
test -f "$bundle/openai-accounts/index.ts"

export HOME="$TMPDIR/home"
export PI_CODING_AGENT_DIR="$HOME/agent"
export PI_OFFLINE=1
export NODE_PATH=
mkdir -p "$HOME" "$PI_CODING_AGENT_DIR"
node --test "$source_root/tests/account-managed-auth.test.mjs"
# The real accounts extension in the Pi SDK, launched and then reloaded.
PI_WORKFLOWS_TEST_SDK="$pi_package/lib/node_modules/@earendil-works/pi-coding-agent" \
  node --experimental-transform-types --import "$source_root/nix/workflows-sdk-resolver.mjs" \
  --test "$source_root/tests/openai-accounts-cross-provider-reload.test.mjs"
timeout 150s node "$source_root/tests/package-load.mjs" "$pi_package/bin/pi" \
  "$bundle/index.ts" --expect accounts '!usage'
mkdir -p "$out"
printf 'Account commands verified in the immutable Pi runtime.\n' >"$out/result"
