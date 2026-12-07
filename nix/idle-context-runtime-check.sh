# Usage: bash idle-context-runtime-check.sh SOURCE
# Runs the idle admission suites against the real Pi SDK and Node from this build.
set -euo pipefail

source_root=$1
mkdir idle-test-source
cp -R "$source_root"/{idle-context-warning,shared,subagent,progress,workflows} idle-test-source/
chmod -R u+w idle-test-source
modules=idle-test-source/node_modules/@earendil-works
mkdir -p "$modules"
ln -s "$PWD" "$modules/pi-coding-agent"
ln -s "$PWD/node_modules/@earendil-works/pi-ai" "$modules/pi-ai"
export HOME="$TMPDIR/idle-home"
mkdir -p "$HOME/agent"
env -u PI_SESSION_ROUTING_FILE -u PI_SESSION_ROUTING_OWNER_SESSION -u PI_PROVIDER \
  PI_CODING_AGENT_DIR="$HOME/agent" PI_OFFLINE=1 timeout 300s node --test \
  idle-test-source/idle-context-warning/runtime-integration.mjs \
  idle-test-source/idle-context-warning/stock-contract.mjs
