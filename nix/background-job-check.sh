# Inputs: SOURCE_ROOT (source tree), FIXTURES (JavaScript fixtures).
# EXTENSION_PACKAGE, MODULE_EXTENSION, MODULE_SHARED: installed trees.
# HAS_TMUX, HAS_NODE, HAS_FLOCK: module package membership; TEST_TMUX: tmux executable.
set -euo pipefail

workdir="$TMPDIR/background-job-check"
srcdir="$workdir/src"
outdir="$workdir/out"
mkdir -p "$workdir/home" "$workdir/tmp"
mkdir -m 700 "$workdir/runtime"
export XDG_RUNTIME_DIR="$workdir/runtime"

sources=(
  background-job/index.ts
  tests/terminal-fixture.ts
  background-job/cleanup-owner.test.ts
  background-job/cancel-deadline.test.ts
  background-job/progress.test.ts
  background-job/progress-manager.test.ts
  background-job/progress-systemd.test.ts
  background-job/process-progress.test.ts
  background-job/manager-publication-race.test.ts
  background-job/output-selection.test.ts
  background-job/dead-session-cleanup.test.ts
  background-job/pane-read-race.test.ts
  background-job/read-races.test.ts
  background-job/reaped-watch.test.ts
  background-job/bounded-work.test.ts
  background-job/runtime-lifetime.test.ts
  background-job/platform.test.ts
  shared/worker-job-cleanup-machine.test.ts
  shared/quiet-state-machine.test.ts
  shared/quiet-state-control-machine.test.ts
  shared/quiet-state-dispatch-machine.test.ts
  shared/quiet-state-policy-machine.test.ts
  shared/quiet-state-ack-machine.test.ts
  shared/runtime-lifetime.test.ts
  shared/verification-worker.test.ts
  subagent/readonly-job-ancestry.test.ts
  subagent/tui-worker-server.ts
)
background_tests=(
  execution-machine.test.mjs verification-launch-machine.test.mjs execution-adoption.test.mjs
  systemd.test.mjs systemd-unpublished-reap.test.mjs streams.test.mjs retention-races.test.mjs
  watch.test.mjs watch-job.test.mjs external-pane-reap.test.mjs failed-start.test.mjs
  completion-delivery.test.mjs readonly-descendants.test.mjs yield.test.mjs flock-store.test.mjs
  supervisor-auth.test.mjs supervised.test.mjs watch-machine.test.mjs
  output-hints.test.mjs
)
entries=("${sources[@]}" "${background_tests[@]/#/background-job/}"
  shared/process-identity.test.mjs)
node "$IMPORT_CLOSURE" "$SOURCE_ROOT" "${entries[@]}" >"$workdir/closure.files"
while IFS= read -r -d '' file; do
  mkdir -p "$srcdir/$(dirname "$file")"
  cp "$SOURCE_ROOT/$file" "$srcdir/$file"
  case "$file" in
  *.ts | *.mts | *.cts) ;;
  *)
    mkdir -p "$outdir/$(dirname "$file")"
    cp "$srcdir/$file" "$outdir/$file"
    chmod u+w "$outdir/$file"
    ;;
  esac
done <"$workdir/closure.files"
printf '%s\n' '{"type":"module"}' >"$srcdir/package.json"

tsc \
  --rewriteRelativeImportExtensions \
  --noCheck \
  --skipLibCheck \
  --module nodenext \
  --moduleResolution nodenext \
  --target es2022 \
  --rootDir "$srcdir" \
  --outDir "$outdir" \
  "${sources[@]/#/$srcdir/}"
tsc -p "$SOURCE_ROOT/terminal" --outDir "$outdir/terminal"
test -f "$outdir/terminal/types.d.ts"
test -f "$outdir/terminal/tmux.d.ts"
node --test "$outdir/subagent/readonly-job-ancestry.test.js"
node --test "$srcdir/shared/process-identity.test.mjs"
node --test "$outdir/shared/verification-worker.test.js"
node --test "$outdir/shared/worker-job-cleanup-machine.test.js"
node --test "$outdir/background-job/cleanup-owner.test.js"
node --test "$outdir/background-job/progress.test.js"
node --test "$outdir/background-job/progress-manager.test.js"
node --test "$outdir/background-job/progress-systemd.test.js"
node --test "$outdir/background-job/process-progress.test.js"
node --test "$outdir/background-job/manager-publication-race.test.js"
node --test "$outdir/background-job/output-selection.test.js"
node --test "$outdir/background-job/dead-session-cleanup.test.js"
node --test "$outdir/background-job/execution-machine.test.mjs"
node --test "$outdir/background-job/verification-launch-machine.test.mjs"
node --test "$outdir/background-job/execution-adoption.test.mjs"
env -i PATH="$PATH" HOME="$workdir/home" TMPDIR="$workdir/tmp" TEST_TMUX="$TEST_TMUX" \
  node --test "$outdir/background-job/pane-read-race.test.js"
node --test "$outdir/background-job/read-races.test.js"
node --test "$outdir/background-job/reaped-watch.test.js"
node "$outdir/background-job/supervisor-auth.test.mjs"
# The watch runner and supervised helpers run on any node from PATH. They must not import
# TypeScript, so load them with type stripping turned off.
for helper in watch-runner.mjs supervised-read.mjs supervisor-auth.mjs; do
  HELPER="$outdir/background-job/$helper" node --no-experimental-strip-types \
    --input-type=module -e 'await import(process.env.HELPER)'
done
node --test "$outdir/background-job/flock-store.test.mjs"
node "$outdir/background-job/output-hints.test.mjs"
substituteInPlace "$outdir/shared/extension-defaults.js" \
  --replace-fail 'from "./extension-config-manifest.json"' \
  'from "./extension-config-manifest.json" with { type: "json" }'

export HOME="$workdir/home"
export PI_CODING_AGENT_DIR="$workdir/agent"
export TMPDIR="$workdir/tmp"
export TEST_TMUX
export TEST_RUNNER="$EXTENSION_PACKAGE/background-job/runner.mjs"
test -f "$EXTENSION_PACKAGE/shared/process-identity.mjs"
if node "$TEST_RUNNER" >"$workdir/runner-import.log" 2>&1; then
  echo "runner unexpectedly accepted missing arguments"
  exit 1
fi
substituteInPlace "$outdir/background-job/streams.test.mjs" \
  --replace-fail "./store.ts" "./store.js" \
  --replace-fail "./manager.ts" "./manager.js"
node "$outdir/background-job/streams.test.mjs"
node "$outdir/background-job/systemd.test.mjs"
node "$outdir/background-job/watch-machine.test.mjs"
node "$outdir/background-job/watch.test.mjs"
node "$outdir/background-job/watch-job.test.mjs"
mkdir -p "$workdir/reap-agent/state/background-jobs-v1" \
  "$workdir/reap-data" "$workdir/reap-state"
: >"$workdir/reap-calls.log"
env -i PATH="$PATH" HOME="$workdir/home" TMPDIR="$workdir/tmp" \
  PI_CODING_AGENT_DIR="$workdir/reap-agent" \
  PI_BACKGROUND_JOB_STORE_ROOT="$workdir/reap-agent/state/background-jobs-v1" \
  XDG_DATA_HOME="$workdir/reap-data" XDG_STATE_HOME="$workdir/reap-state" \
  FAKE_TMUX_MODE=default FAKE_TMUX_CALL_LOG="$workdir/reap-calls.log" \
  node "$outdir/background-job/external-pane-reap.test.mjs"
env -i PATH="$PATH" HOME="$workdir/home" TMPDIR="$workdir/tmp" TEST_TMUX="$TEST_TMUX" \
  PI_CODING_AGENT_DIR="$workdir/reap-agent" \
  PI_BACKGROUND_JOB_STORE_ROOT="$workdir/reap-agent/state/background-jobs-v1" \
  XDG_DATA_HOME="$workdir/reap-data" XDG_STATE_HOME="$workdir/reap-state" \
  timeout -k 10s 180s node "$outdir/background-job/systemd-unpublished-reap.test.mjs"

earendil="$outdir/node_modules/@earendil-works/pi-coding-agent"
mkdir -p "$earendil"
printf '%s\n' '{"type":"module","main":"index.js"}' >"$earendil/package.json"
cp "$FIXTURES/earendil-coding-agent.mjs" "$earendil/index.js"
mkdir -p "$outdir/node_modules/@sinclair/typebox" \
  "$outdir/node_modules/@mariozechner/pi-coding-agent" \
  "$outdir/node_modules/@mariozechner/pi-tui"
for packageName in @sinclair/typebox @mariozechner/pi-coding-agent @mariozechner/pi-tui; do
  cat >"$outdir/node_modules/$packageName/package.json" <<EOF
{ "name": "$packageName", "type": "module", "main": "./index.js" }
EOF
done
cp "$FIXTURES/typebox.mjs" "$outdir/node_modules/@sinclair/typebox/index.js"
ln -s ../@sinclair/typebox "$outdir/node_modules/@earendil-works/pi-ai"
cp "$FIXTURES/coding-agent.mjs" "$outdir/node_modules/@mariozechner/pi-coding-agent/index.js"
cp "$FIXTURES/tui.mjs" "$outdir/node_modules/@mariozechner/pi-tui/index.js"
node --test "$outdir/background-job/platform.test.js"
node --test "$outdir/background-job/cancel-deadline.test.js"
node --test "$outdir/background-job/bounded-work.test.js"
node --test "$outdir/background-job/runtime-lifetime.test.js"
node "$outdir/background-job/readonly-descendants.test.mjs"
substituteInPlace "$outdir/background-job/yield.test.mjs" \
  --replace-fail '../shared/background-job.ts' '../shared/background-job.js'
node "$outdir/background-job/yield.test.mjs"
node "$outdir/shared/quiet-state-machine.test.js"
node "$outdir/shared/quiet-state-control-machine.test.js"
node "$outdir/shared/quiet-state-dispatch-machine.test.js"
node "$outdir/shared/quiet-state-policy-machine.test.js"
node "$outdir/shared/quiet-state-ack-machine.test.js"
node --test "$outdir/shared/runtime-lifetime.test.js"
node "$outdir/background-job/completion-delivery.test.mjs"
PI_CODING_AGENT_DIR="$workdir/retention-races-agent" \
  node "$outdir/background-job/retention-races.test.mjs"
node "$outdir/background-job/failed-start.test.mjs"
mkdir -p "$workdir/systemd-bin" "$workdir/systemd-state"
cp "$SOURCE_ROOT/nix/fake-systemd.py" "$workdir/systemd-bin/systemd-run"
chmod +x "$workdir/systemd-bin/systemd-run"
patchShebangs "$workdir/systemd-bin/systemd-run"
ln -s systemd-run "$workdir/systemd-bin/systemctl"
export TEST_SYSTEMD_STATE="$workdir/systemd-state"
export PATH="$workdir/systemd-bin:$PATH"
env -u PI_SUPERVISED -u PI_AUTO -u AGENTSH_SESSION_SUPERVISOR -u AGENTSH_CHILD_CAPABILITY \
  PI_CODING_AGENT_DIR="$workdir/supervised-agent" \
  node "$outdir/background-job/supervised.test.mjs"
cp "$FIXTURES/contract.mjs" "$workdir/contract.mjs"
contractSocket="$workdir/contract.sock"
caller=$(tmux -S "$contractSocket" -f /dev/null new-session -d -P -F '#{pane_id}' \
  -x 240 -y 200 -s caller 'sleep 120')
trap 'tmux -S "$contractSocket" kill-server 2>/dev/null || true' EXIT
TMUX="$contractSocket,0,0" TMUX_PANE="$caller" PI_CODING_AGENT_DIR="$workdir/agent" \
  node "$workdir/contract.mjs"
test -d "$MODULE_EXTENSION"
test -f "$MODULE_EXTENSION/index.ts"
test -f "$MODULE_SHARED/agentsh-mode.ts"
test "$HAS_TMUX" = 1
test "$HAS_NODE" = 1
test "$HAS_FLOCK" = 1
test -f "$MODULE_SHARED/host-maintenance.ts"
test -f "$MODULE_SHARED/upgrade-floor.ts"

test -f "$EXTENSION_PACKAGE/background-job/index.ts"
test -f "$EXTENSION_PACKAGE/shared/process-identity.mjs"
test -f "$EXTENSION_PACKAGE/background-job/runner.mjs"
test -f "$EXTENSION_PACKAGE/shared/agentsh-mode.ts"
filter='[.pi.extensions[] | select(. == "background-job")] | length'
test "$(jq "$filter" "$SOURCE_ROOT/package.json")" = 1
test "$(jq -c '.pi.extensions' "$EXTENSION_PACKAGE/package.json")" = '["index.ts"]'

mkdir -p "$out"
touch "$out/passed"
