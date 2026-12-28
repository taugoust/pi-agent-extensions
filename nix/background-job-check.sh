# Inputs: SOURCE_ROOT (source tree), FIXTURES (JavaScript fixtures).
# EXTENSION_PACKAGE, MODULE_EXTENSION, MODULE_SHARED: installed trees.
# HAS_TMUX, HAS_NODE, HAS_FLOCK: module package membership; TEST_TMUX: tmux executable.
# MAINTENANCE_PATH, MAINTENANCE_EXEC, MAINTENANCE_TIMEOUT, HAS_MAINTENANCE_TIMER, GIT_BIN, PI_EXE:
# host maintenance units.
set -euo pipefail

workdir="$TMPDIR/background-job-check"
srcdir="$workdir/src"
outdir="$workdir/out"
mkdir -p "$srcdir/background-job" "$srcdir/shared" "$srcdir/subagent" \
  "$srcdir/workflows/goal" "$outdir/background-job" "$workdir/home" "$workdir/tmp"

copy_sources() {
  local dir=$1
  shift
  local file
  for file in "$@"; do
    cp "$SOURCE_ROOT/$dir/$file" "$srcdir/$dir/"
  done
}
subagent_sources=(
  readonly-job-ancestry.test.ts tui-worker-store.ts acceptance.ts managed-goal.ts goal-policy.ts
  native-group-store.ts owner-lock.ts physical-path.ts
  pi-auto-goal-environment.ts goal-rpc.ts
  verification-machine.ts verification-output.ts
  worker-turn-machine.ts continuation-budget-machine.ts worker-interactions-machine.ts outcome.ts
)
shared_sources=(
  tui-worker-protocol.ts readonly-job-ancestry.ts verification-worker.ts verification-worker.test.ts
  task-interactions.ts foreground-tasks.ts tool-presentation.ts worker-interrupt-machine.ts
  agentsh-mode.ts background-job.ts job-reap-timeout.ts harness-readonly.ts read-revision.ts
  worker-job-cleanup-machine.ts worker-job-cleanup-machine.test.ts
  task-presentation.ts watch-menu.ts redact-command.ts approval-request.ts
  process-identity.mjs process-identity.d.mts process-identity.test.mjs
  quiet-state.ts idle-admission.ts extension-defaults.ts extension-config-manifest.json
  notification-limits.ts deadline.ts runtime-lifetime.ts runtime-lifetime.test.ts
  quiet-state-machine.ts quiet-state-machine.test.ts
  quiet-state-control-machine.ts quiet-state-control-machine.test.ts
  quiet-state-dispatch-machine.ts quiet-state-dispatch-machine.test.ts
  quiet-state-policy-machine.ts quiet-state-policy-machine.test.ts
  quiet-state-ack-machine.ts quiet-state-ack-machine.test.ts
  status-line.ts worktree-lock.ts process-owner.ts process-owner-evidence.ts
)
background_sources=(
  index.ts manager.ts cleanup-owner.ts cleanup-owner.test.ts publication.ts cancel-deadline.test.ts
  systemd.ts systemd.test.mjs systemd-unpublished-reap.test.mjs
  progress.ts progress-notification.ts progress.test.ts progress-manager.test.ts
  progress-systemd.test.ts process-progress.ts process-progress.test.ts
  manager-publication-race.test.ts output-selection.test.ts dead-session-cleanup.test.ts
  retention.ts runtime-lifetime.test.ts
  retention-races.test.mjs platform.test.ts store.ts tmux.ts
  owned-lock-machine.ts owned-lock-machine.test.mjs
  reader-gate-machine.ts
  execution-machine.mjs execution-machine.test.mjs
  execution-start.mjs
  verification-launch-machine.mjs verification-launch-machine.test.mjs
  execution-adoption.mjs execution-adoption.test.mjs
  completion-removal-machine.mjs
  completion-manager-machine.mjs
  completion-store-machine.mjs
  types.ts
  streams.test.mjs runner.mjs watch.ts watch-runner.mjs watch.test.mjs watch-job.test.mjs
  external-pane.ts external-pane-reap.test.mjs runtime-path.ts
  failed-start.test.mjs
  completion-process.mjs completion-race.mjs completion-delivery.test.mjs
  readonly-descendants.test.mjs yield.test.mjs output-hints.ts
  output-hints.test.mjs flock-store.test.mjs supervised-client.mjs
  supervised-read.mjs
  supervisor-auth.mjs supervisor-auth.test.mjs supervised.test.mjs
  pane-read-race.test.ts read-races.test.ts reaped-watch.test.ts bounded-work.test.ts
  watch-output.mjs watch-machine.mjs watch-machine.test.mjs
)
copy_sources subagent "${subagent_sources[@]}"
copy_sources workflows/goal repositories.ts
copy_sources shared "${shared_sources[@]}"
copy_sources background-job "${background_sources[@]}"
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
  "$srcdir/background-job/index.ts" \
  "$srcdir/background-job/manager.ts" \
  "$srcdir/background-job/cleanup-owner.test.ts" \
  "$srcdir/background-job/cancel-deadline.test.ts" \
  "$srcdir/background-job/progress.test.ts" \
  "$srcdir/background-job/progress-manager.test.ts" \
  "$srcdir/background-job/progress-systemd.test.ts" \
  "$srcdir/background-job/process-progress.test.ts" \
  "$srcdir/background-job/manager-publication-race.test.ts" \
  "$srcdir/background-job/output-selection.test.ts" \
  "$srcdir/background-job/dead-session-cleanup.test.ts" \
  "$srcdir/background-job/pane-read-race.test.ts" \
  "$srcdir/background-job/read-races.test.ts" \
  "$srcdir/background-job/reaped-watch.test.ts" \
  "$srcdir/background-job/bounded-work.test.ts" \
  "$srcdir/background-job/runtime-lifetime.test.ts" \
  "$srcdir/background-job/platform.test.ts" \
  "$srcdir/background-job/retention.ts" \
  "$srcdir/background-job/store.ts" \
  "$srcdir/background-job/tmux.ts" \
  "$srcdir/background-job/types.ts" \
  "$srcdir/shared/agentsh-mode.ts" \
  "$srcdir/shared/worker-job-cleanup-machine.test.ts" \
  "$srcdir/shared/quiet-state-machine.test.ts" \
  "$srcdir/shared/quiet-state-control-machine.test.ts" \
  "$srcdir/shared/quiet-state-dispatch-machine.test.ts" \
  "$srcdir/shared/quiet-state-policy-machine.test.ts" \
  "$srcdir/shared/quiet-state-ack-machine.test.ts" \
  "$srcdir/shared/runtime-lifetime.test.ts" \
  "$srcdir/shared/verification-worker.test.ts" \
  "$srcdir/subagent/readonly-job-ancestry.test.ts"
node --test "$outdir/subagent/readonly-job-ancestry.test.js"
cp "$srcdir/shared/process-identity.mjs" "$outdir/shared/"
node --test "$srcdir/shared/process-identity.test.mjs"
node --test "$outdir/shared/verification-worker.test.js"
node --test "$outdir/shared/worker-job-cleanup-machine.test.js"
node --test "$outdir/background-job/cleanup-owner.test.js"
background_tests=(
  completion-manager-machine.mjs
  completion-removal-machine.mjs
  completion-store-machine.mjs
  execution-machine.mjs execution-machine.test.mjs
  execution-start.mjs
  verification-launch-machine.mjs verification-launch-machine.test.mjs
  execution-adoption.mjs execution-adoption.test.mjs
  systemd.test.mjs systemd-unpublished-reap.test.mjs
  streams.test.mjs retention-races.test.mjs
  runner.mjs watch-runner.mjs
  watch.test.mjs watch-job.test.mjs external-pane-reap.test.mjs
  failed-start.test.mjs
  completion-process.mjs completion-race.mjs completion-delivery.test.mjs
  readonly-descendants.test.mjs yield.test.mjs flock-store.test.mjs
  supervised-client.mjs
  supervised-read.mjs supervisor-auth.mjs supervisor-auth.test.mjs supervised.test.mjs
  watch-output.mjs watch-machine.mjs watch-machine.test.mjs
)
for file in "${background_tests[@]}"; do
  cp "$srcdir/background-job/$file" "$outdir/background-job/"
done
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
cp "$srcdir/background-job/owned-lock-machine.test.mjs" "$outdir/background-job/"
node "$outdir/background-job/owned-lock-machine.test.mjs"
node --test "$outdir/background-job/flock-store.test.mjs"
cp "$srcdir/background-job/output-hints.test.mjs" "$outdir/background-job/"
node "$outdir/background-job/output-hints.test.mjs"
cp "$srcdir/shared/extension-config-manifest.json" "$outdir/shared/"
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
# Host maintenance is on by default. Pi runs the shipped entrypoint with git on PATH.
test "$HAS_MAINTENANCE_TIMER" = 1
test -n "$MAINTENANCE_TIMEOUT"
[[ "$MAINTENANCE_EXEC" == "$PI_EXE "*" --no-extensions "*" --extension "* ]]
[[ ":${MAINTENANCE_PATH#PATH=}:" == *":$GIT_BIN:"* ]]
test "$(dirname "${MAINTENANCE_EXEC##* }")" = "$MODULE_SHARED"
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
