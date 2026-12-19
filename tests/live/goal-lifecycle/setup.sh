#!/usr/bin/env bash
# Start an isolated parent Pi for live Goal lifecycle tests.
# Usage: setup.sh SOURCE_CHECKOUT
# Prints the private root. Everything lives under it except Claude auth,
# which uses the real Claude config through CLAUDE_CONFIG_DIR so tokens are not copied.
set -euo pipefail
umask 077

source_root=$(cd "${1:?source checkout}" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
# The Pi binary under test, and the agent directory whose settings and extensions are copied.
raw_pi=${E2E_PI_BIN:-$(command -v pi)}
real_agent=${E2E_AGENT_SOURCE:-${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}}
claude_config=${E2E_CLAUDE_CONFIG_DIR:-$HOME/.claude}
tmux_bin=$(command -v tmux)

root=$(mktemp -d "/run/user/$(id -u)/e2e-goals.XXXXXX")
agent=$root/agent
mkdir -p "$agent/extensions" "$root/home" "$root/state" "$root/data" "$root/tmp" \
  "$root/sessions" "$root/tui" "$root/goals"

cp -L "$real_agent/settings.json" "$agent/settings.json"
[ -d "$real_agent/defaults" ] && cp -rL "$real_agent/defaults" "$agent/defaults"
if [ -f "$real_agent/claude-bridge.json" ]; then
  cp -L "$real_agent/claude-bridge.json" "$agent/claude-bridge.json"
fi
cp -rL "$real_agent/extensions/." "$agent/extensions/"
chmod -R u+w "$agent"
# Never inherit the deployed Goal database through copied defaults.
mkdir -p "$agent/defaults"
node -e '
const fs = require("fs");
const file = process.argv[1];
const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
settings.goals = { ...settings.goals, taskData: process.argv[2] };
fs.writeFileSync(file, JSON.stringify(settings));
' "$agent/defaults/workflows.json" "$root/goals"
# Extensions under test come from the source checkout.
tested="workflows shared subagent subagent-finalizer progress questionnaire"
tested="$tested background-job permission-gate"
for directory in $tested; do
  rm -rf "${agent:?}/extensions/$directory"
  mkdir -p "$agent/extensions/$directory"
  cp -rL "$source_root/$directory/." "$agent/extensions/$directory/"
done
cp "$here/e2e-driver.ts" "$root/e2e-driver.ts"
# Test-only seam: simulate a slow parent (as on eliza) by delaying the resume's
# first observation of the restored coordinator.
if [ -n "${E2E_RESUME_DELAY_MS:-}" ]; then
  node "$here/resume-delay-seam.mjs" "$agent/extensions/subagent/goal-executor.ts" \
    "$E2E_RESUME_DELAY_MS"
  echo "resume delay seam ${E2E_RESUME_DELAY_MS} ms" >"$root/seam.txt"
fi

# Test-only seam: the first resume fails after launching its coordinator.
if [ -n "${E2E_RESUME_FAIL_ONCE:-}" ]; then
  node "$here/resume-fail-seam.mjs" "$agent/extensions/subagent/goal-executor.ts" \
    "$root/resume-failed"
  echo "resume fails once" >>"$root/seam.txt"
fi

# Test-only seam: while $root/stop-hangs exists, a Goal stop never confirms.
if [ -n "${E2E_STOP_HANG:-}" ]; then
  node "$here/stop-hang-seam.mjs" "$agent/extensions/subagent/tui-native.ts" "$root/stop-hangs"
  echo "stop hangs while $root/stop-hangs exists" >>"$root/seam.txt"
fi

# Test-only seam: the first worker startup gives up at once.
if [ -n "${E2E_STARTUP_FAIL_ONCE:-}" ]; then
  node "$here/startup-fail-seam.mjs" "$agent/extensions/subagent/tui-worker-tmux.ts" \
    "$root/startup-failed"
  echo "startup fails once" >>"$root/seam.txt"
fi

# Keep only the Claude bridge package. Paseo would reach real external state.
node -e '
const fs = require("fs");
const path = process.argv[1];
const settings = JSON.parse(fs.readFileSync(path, "utf8"));
settings.packages = (settings.packages ?? []).filter((p) => /pi-claude-bridge/.test(p));
// E2E_PARENT_MODEL (provider/model) runs a real parent instead of the scripted one.
const parent = process.env.E2E_PARENT_MODEL ?? "e2e/driver";
settings.defaultProvider = parent.slice(0, parent.indexOf("/"));
settings.defaultModel = parent.slice(parent.indexOf("/") + 1);
fs.writeFileSync(path, JSON.stringify(settings, null, 2));
' "$agent/settings.json"
# Every tier on claude-bridge is haiku, so coordinators and workers only use haiku.
cat >"$agent/model-tiers.json" <<'EOF'
{"claude-bridge": {
  "cheap": "claude-haiku-5-5",
  "expensive": "claude-haiku-5-5",
  "superintelligence": "claude-haiku-5-5"
}}
EOF

# A small Git repository for coordinators to work in.
repo=$root/repo
mkdir -p "$repo"
git -C "$repo" init -q -b main
git -C "$repo" -c user.name=e2e -c user.email=e2e@localhost commit -q --allow-empty -m init

socket=$root/tmux.sock
env -i \
  HOME="$root/home" \
  USER="$(id -un)" \
  LOGNAME="$(id -un)" \
  SHELL=/bin/sh \
  TERM=xterm-256color \
  LANG=C.UTF-8 \
  PATH="$(dirname "$raw_pi"):$PATH" \
  XDG_RUNTIME_DIR="/run/user/$(id -u)" \
  XDG_STATE_HOME="$root/state" \
  XDG_DATA_HOME="$root/data" \
  TMPDIR="$root/tmp" \
  CLAUDE_CONFIG_DIR="$claude_config" \
  PI_CODING_AGENT_DIR="$agent" \
  PI_CODING_AGENT_SESSION_DIR="$root/sessions" \
  PI_TUI_WORKER_STATE_ROOT="$root/tui" \
  PI_TUI_WORKER_LAUNCHER="$raw_pi" \
  PI_TUI_WORKER_LAUNCH_MODE=none \
  ${PI_SUBAGENT_FINISHED_EXIT_MS:+PI_SUBAGENT_FINISHED_EXIT_MS="$PI_SUBAGENT_FINISHED_EXIT_MS"} \
  ${PI_COORDINATOR_COMPACT_TOKENS:+PI_COORDINATOR_COMPACT_TOKENS="$PI_COORDINATOR_COMPACT_TOKENS"} \
  E2E_ROOT="$root" \
  "$tmux_bin" -S "$socket" -f /dev/null new-session -d -s e2e -x 220 -y 50 -c "$repo" \
  "$raw_pi -e $root/e2e-driver.ts; echo PI-EXITED \$?; sleep 86400"

printf '%s\n' "$root"
