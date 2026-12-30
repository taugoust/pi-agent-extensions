# Usage: source driver.sh SOURCE PI BUNDLE FIXTURE BUN_PI
# PROFILE_TEST_LOG, PROFILE_TEST_RESULT and PROFILE_TMUX_SOCKET identify the private fixture.
set -euo pipefail

source_root=$1
pi=$2
bundle=$3
fixture=$4
result=0
node "$source_root/tests/subagent-profiles-native.mjs" \
  "$pi" "$bundle/index.ts" \
  "$fixture" "$5" >"$PROFILE_TEST_LOG" 2>&1 || result=$?
printf '%s\n' "$result" >"$PROFILE_TEST_RESULT"
tmux -S "$PROFILE_TMUX_SOCKET" wait-for -S profiles-done
# Keep the real calling pane alive until the outer fixture reads the result
# and destroys only its own server, including on test failure or timeout.
exec tail -f /dev/null
