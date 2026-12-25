# Inputs: SOURCE_ROOT (source tree), FIXTURES (JavaScript fixtures).
# PI_QUEUE_MODULE: the pinned SDK queue module; exported for the SDK stub.
set -euo pipefail
export PI_QUEUE_MODULE
export HOME="$TMPDIR/home"
export PI_CODING_AGENT_DIR="$HOME/agent"
export NO_COLOR=1
mkdir -p "$PI_CODING_AGENT_DIR" src/progress src/shared \
  src/node_modules/@earendil-works/pi-coding-agent
cp "$SOURCE_ROOT/progress/settings.ts" "$SOURCE_ROOT/progress/settings.test.ts" src/progress/
cp "$SOURCE_ROOT/shared/extension-defaults.ts" \
  "$SOURCE_ROOT/shared/extension-config-manifest.json" src/shared/
cat >src/node_modules/@earendil-works/pi-coding-agent/package.json <<'EOF'
{ "name": "@earendil-works/pi-coding-agent", "type": "module", "main": "./index.js" }
EOF
# The only stub is the controlled root locator. Re-export the actual pinned
# SDK queue from its immutable npm source (its imports are Node builtins).
# No settings, filesystem, or scheduling behavior is reimplemented.
cp "$FIXTURES/earendil-coding-agent.mjs" src/node_modules/@earendil-works/pi-coding-agent/index.js
bun test --timeout 10000 ./src/progress/settings.test.ts

touch "$out"
