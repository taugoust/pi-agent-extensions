# Usage: source subagent-check.sh
# Inputs (environment): srcRoot, fixtureRoot, sandboxOnlyBundle, subagentOnlyBundle, piAutoBundle,
# mkfifoBin, piBin (empty to skip real-Pi tests), tuiRootLauncher, tuiRootMode.
set -euo pipefail

export HOME="$TMPDIR/home"
export PI_CODING_AGENT_DIR="$HOME/agent"
export PI_TUI_WORKER_STATE_ROOT="$TMPDIR/tui-worker-state"
workdir="$TMPDIR/subagent-check"
mkdir -p "$PI_CODING_AGENT_DIR" "$PI_TUI_WORKER_STATE_ROOT" \
  "$workdir/src/subagent" "$workdir/src/shared" "$workdir/out"
cp -R "$srcRoot/workflows" "$workdir/src/"
sources=(
  subagent/worker-interactions-machine.ts
  subagent/worker-interactions-machine.test.ts
  subagent/continuation-budget-machine.ts
  subagent/continuation-budget-machine.test.ts
  subagent/child-control-machine.ts
  subagent/background-machine.ts
  subagent/background-machine.test.ts
  subagent/pi-auto-account-routing.ts
  subagent/pi-auto-host-account-enforcement.ts
  subagent/pi-auto-host-routing.ts
  subagent/pi-auto-account-routing.test.ts
  subagent/pi-invocation.ts
  subagent/pi-invocation.test.ts
  subagent/config.ts
  subagent/config.test.ts
  subagent/profiles.ts
  subagent/profiles.test.ts
  shared/session-routing.ts
  shared/session-routing-machine.ts
  shared/subagent-routing.ts
  shared/account-controls.ts
  shared/session-routing.test.ts
  shared/extension-defaults.ts
  shared/model-tiers.ts
  shared/model-tiers.test.ts
  shared/extension-config-manifest.json
  shared/process-identity.mjs
  shared/process-identity.d.mts
  shared/process-identity.test.mjs
  subagent/process-identity.ts
  subagent/process-identity.test.ts
  subagent/platform.ts
  subagent/platform.test.ts
  subagent/backend.ts
  shared/background-job.ts
  shared/background-job-schema.ts
  shared/worker-job-cleanup-machine.ts
  subagent/job-interaction.ts
  subagent/job-interaction.test.ts
  subagent/native-child-grants.ts
  subagent/agentsh-child-launch.test.ts
  subagent/background.ts
  subagent/legacy-reap.test.ts
  subagent/control.ts
  subagent/outcome.ts
  subagent/outcome.test.ts
  subagent/resume.ts
  subagent/native-task-machine.ts
  subagent/native-task-machine.test.ts
  subagent/resume.test.ts
  subagent/dashboard.ts
  subagent/dashboard.test.ts
  shared/task-presentation.ts
  shared/watch-menu.ts
  shared/task-interactions.ts
  shared/quiet-state.ts
  shared/approval-prompts.ts
  shared/status-line.ts
  shared/redact-command.ts
  shared/forge-token-values.ts
  shared/quiet-state-machine.ts
  shared/quiet-state-machine.test.ts
  shared/quiet-state-control-machine.ts
  shared/notification-limits.ts
  shared/quiet-state-control-machine.test.ts
  shared/quiet-state-dispatch-machine.ts
  shared/quiet-state-dispatch-machine.test.ts
  shared/quiet-state-policy-machine.ts
  shared/quiet-state-policy-machine.test.ts
  shared/quiet-state-ack-machine.ts
  shared/quiet-state-ack-machine.test.ts
  shared/idle-admission.ts
  shared/quiet-state.test.ts
  shared/root-prompt-relay.ts
  shared/root-prompt-relay.test.ts
  shared/guidance-notifications.test.ts
  subagent/control.test.ts
  subagent/child-control-machine.test.ts
  subagent/foreground-handoff.ts
  subagent/foreground-handoff-machine.ts
  subagent/foreground-handoff-machine.test.ts
  subagent/native-rpc.ts
  subagent/native-rpc.test.ts
  subagent/native-rpc-machine.ts
  subagent/native-rpc-machine.test.ts
  subagent/parallel-result.ts
  subagent/permission-proxy.ts
  subagent/permission-relay.ts
  subagent/permission-relay-machine.ts
  subagent/permission-relay-machine.test.ts
  shared/subagent-permission-machine.ts
  shared/subagent-permission-machine.test.ts
  subagent/result-artifact.ts
  shared/agentsh-mode.ts
  shared/subagent-permission.ts
)
for file in "${sources[@]}"; do
  cp "$srcRoot/$file" "$workdir/src/$file"
done
manifest='"./extension-config-manifest.json"'
substituteInPlace "$workdir/src/shared/extension-defaults.ts" \
  --replace-fail "from $manifest;" "from $manifest with { type: \"json\" };"
printf '%s\n' '{ "type": "module" }' >"$workdir/src/package.json"

compileSources=(
  subagent/continuation-budget-machine.test.ts
  subagent/worker-interactions-machine.test.ts
  subagent/background-machine.test.ts
  subagent/pi-auto-account-routing.ts
  subagent/pi-auto-host-account-enforcement.ts
  subagent/pi-auto-host-routing.ts
  subagent/pi-auto-account-routing.test.ts
  subagent/process-identity.test.ts
  subagent/platform.test.ts
  subagent/backend.ts
  shared/background-job.ts
  shared/background-job-schema.ts
  shared/worker-job-cleanup-machine.ts
  subagent/job-interaction.ts
  subagent/job-interaction.test.ts
  subagent/native-child-grants.ts
  subagent/agentsh-child-launch.test.ts
  subagent/background.ts
  subagent/legacy-reap.test.ts
  subagent/control.ts
  subagent/outcome.ts
  subagent/config.test.ts
  subagent/pi-invocation.test.ts
  subagent/profiles.test.ts
  shared/session-routing.test.ts
  shared/model-tiers.test.ts
  subagent/outcome.test.ts
  subagent/resume.ts
  subagent/native-task-machine.ts
  subagent/native-task-machine.test.ts
  subagent/resume.test.ts
  subagent/dashboard.ts
  subagent/dashboard.test.ts
  shared/quiet-state.test.ts
  shared/quiet-state-machine.test.ts
  shared/quiet-state-control-machine.test.ts
  shared/quiet-state-dispatch-machine.test.ts
  shared/quiet-state-policy-machine.test.ts
  shared/quiet-state-ack-machine.test.ts
  shared/root-prompt-relay.ts
  shared/root-prompt-relay.test.ts
  shared/guidance-notifications.test.ts
  subagent/control.test.ts
  subagent/child-control-machine.test.ts
  subagent/foreground-handoff.ts
  subagent/foreground-handoff-machine.test.ts
  subagent/native-rpc.ts
  subagent/native-rpc.test.ts
  subagent/native-rpc-machine.test.ts
  subagent/parallel-result.ts
  subagent/permission-proxy.ts
  subagent/permission-relay.ts
  subagent/permission-relay-machine.test.ts
  shared/subagent-permission-machine.test.ts
  subagent/result-artifact.ts
  shared/agentsh-mode.ts
  shared/subagent-permission.ts
)
compilePaths=()
for file in "${compileSources[@]}"; do
  compilePaths+=("$workdir/src/$file")
done
tsc \
  --rewriteRelativeImportExtensions \
  --resolveJsonModule \
  --noCheck \
  --skipLibCheck \
  --module nodenext \
  --moduleResolution nodenext \
  --target es2022 \
  --rootDir "$workdir/src" \
  --outDir "$workdir/out" \
  "${compilePaths[@]}"
cp "$workdir/src/shared/process-identity.mjs" "$workdir/out/shared/"
cp "$workdir/src/shared/process-identity.test.mjs" "$workdir/out/shared/"

legacyPi="$workdir/out/node_modules/@mariozechner/pi-coding-agent"
mkdir -p "$legacyPi"
printf '%s\n' \
  '{ "name": "@mariozechner/pi-coding-agent", "type": "module", "main": "./index.js" }' \
  >"$legacyPi/package.json"
cp "$fixtureRoot/legacy-pi-stub.mjs" "$legacyPi/index.js"

pi="$workdir/out/node_modules/@earendil-works/pi-coding-agent"
mkdir -p "$pi"
printf '%s\n' \
  '{ "name": "@earendil-works/pi-coding-agent", "type": "module", "main": "./index.js" }' \
  >"$pi/package.json"
# Guidance registration needs schema helpers; real-Pi fixtures use the actual SDK.
piAi="$workdir/out/node_modules/@earendil-works/pi-ai"
mkdir -p "$piAi"
printf '%s\n' \
  '{ "name": "@earendil-works/pi-ai", "type": "module", "main": "./index.js" }' \
  >"$piAi/package.json"
cp "$fixtureRoot/pi-ai-stub.mjs" "$piAi/index.js"
# Loading subagent/index.ts directly also needs its render and schema packages.
piTui="$workdir/out/node_modules/@mariozechner/pi-tui"
mkdir -p "$piTui"
printf '%s\n' '{ "name": "@mariozechner/pi-tui", "type": "module", "main": "./index.js" }' \
  >"$piTui/package.json"
cp "$fixtureRoot/pi-tui-stub.mjs" "$piTui/index.js"
typebox="$workdir/out/node_modules/@sinclair/typebox"
mkdir -p "$typebox"
printf '%s\n' '{ "name": "@sinclair/typebox", "type": "module", "main": "./index.js" }' \
  >"$typebox/package.json"
cp "$fixtureRoot/typebox-stub.mjs" "$typebox/index.js"
export PI_SUBAGENT_TEST_AGENT_DIR="$workdir/isolated-agent"
mkdir -p "$PI_SUBAGENT_TEST_AGENT_DIR"
# Deliberately narrow double; real-Pi integration below exercises the actual SDK/runtime.
cp "$fixtureRoot/pi-coding-agent-stub.mjs" "$pi/index.js"

node --test "$workdir/out/subagent/permission-relay-machine.test.js"
node --test "$workdir/out/subagent/agentsh-child-launch.test.js"
node --test "$workdir/out/subagent/job-interaction.test.js"
node --test "$workdir/out/shared/process-identity.test.mjs"
node --test "$workdir/out/shared/subagent-permission-machine.test.js"
node --test "$workdir/out/subagent/background-machine.test.js"
node --test "$workdir/out/subagent/process-identity.test.js"
node --test "$workdir/out/subagent/platform.test.js"
node --test "$workdir/out/subagent/legacy-reap.test.js"
node "$workdir/out/subagent/control.test.js"
node --test "$workdir/out/subagent/foreground-handoff-machine.test.js"
node "$workdir/out/subagent/child-control-machine.test.js"
node --test "$workdir/out/shared/root-prompt-relay.test.js"
node --test "$workdir/out/subagent/config.test.js"
cp -R "$srcRoot/subagent/agents" "$workdir/out/subagent/agents"
node --test "$workdir/out/subagent/profiles.test.js"
# Only Pi Auto bundles host saved-Goal coordinators and their account enforcement.
[ -f "$piAutoBundle/subagent/pi-auto-host-routing.ts" ]
for helper in accounts account-store storage account-activation account-controls \
  accounts-protocol oauth oauth-credential-source runtime-auth session-follower \
  session-selection; do
  [ -f "$piAutoBundle/openai-accounts/$helper.ts" ]
done
[ -f "$piAutoBundle/openai-accounts/proper-lockfile.d.ts" ]
for dependency in proper-lockfile graceful-fs signal-exit; do
  [ -f "$piAutoBundle/openai-accounts/node_modules/$dependency/package.json" ]
done
! jq -e '.pi.extensions[] | strings | contains("openai-accounts")' \
  "$piAutoBundle/package.json" >/dev/null
[ ! -e "$subagentOnlyBundle/openai-accounts" ]
[ ! -e "$sandboxOnlyBundle/openai-accounts" ]
node --test "$workdir/out/subagent/pi-auto-account-routing.test.js"
node --test "$workdir/out/shared/session-routing.test.js"
node --test "$workdir/out/shared/model-tiers.test.js"
node "$workdir/out/subagent/continuation-budget-machine.test.js"
node "$workdir/out/subagent/worker-interactions-machine.test.js"
node "$workdir/out/subagent/outcome.test.js"
node "$workdir/out/subagent/resume.test.js"
node "$workdir/out/subagent/dashboard.test.js"
node "$workdir/out/subagent/pi-invocation.test.js"
node "$workdir/out/shared/quiet-state.test.js"
node "$workdir/out/shared/quiet-state-machine.test.js"
node "$workdir/out/shared/quiet-state-control-machine.test.js"
node "$workdir/out/shared/quiet-state-dispatch-machine.test.js"
node "$workdir/out/shared/quiet-state-policy-machine.test.js"
node "$workdir/out/shared/quiet-state-ack-machine.test.js"
node --test "$workdir/out/shared/guidance-notifications.test.js"
node --test "$workdir/out/subagent/native-rpc-machine.test.js"
TEST_MKFIFO="$mkfifoBin" node "$workdir/out/subagent/native-rpc.test.js"

# Native TUI tests need TS transformation, including constructor parameter properties.
# The real Pi, when supplied, uses a local provider: no model/API requests.
mkdir -p "$workdir/tui-runtime"
runtimeSources=(
  tests
  subagent
  shared
  workflows
  progress
  permission-gate
  background-job
  questionnaire
  idle-context-warning
)
for dir in "${runtimeSources[@]}"; do
  cp -R "$srcRoot/$dir" "$workdir/tui-runtime/"
done
chmod -R u+rwX "$workdir/tui-runtime"
ln -s "$workdir/out/node_modules" "$workdir/tui-runtime/node_modules"
# Raw Node TS fixtures need source-relative TS imports, unlike compiled output.
python3 "$fixtureRoot/rewrite-ts-imports.py" "$workdir/tui-runtime"
substituteInPlace "$workdir/tui-runtime/shared/extension-defaults.ts" \
  --replace-fail "from $manifest;" "from $manifest with { type: \"json\" };"
if [[ -n "$piBin" ]]; then
  PI_TUI_TEST_PI="$piBin" node --experimental-transform-types --test \
    "$workdir/tui-runtime/subagent/pi-auto-goal-launch.test.ts" \
    "$workdir/tui-runtime/subagent/pi-auto-goal-environment.test.ts"
fi
if [[ -n "$piBin" ]]; then
  PI_BIN="$piBin" python3 "$srcRoot/background-job/reload.test.py"
  PI_BIN="$piBin" python3 "$srcRoot/subagent/quiet-state-reload.test.py"
  PI_BIN="$piBin" python3 "$srcRoot/subagent/foreground-tasks-reload.test.py"
  export PI_TUI_TEST_PI="$piBin"
  export PI_TUI_ROOT_LAUNCHER="$tuiRootLauncher"
  export PI_TUI_ROOT_MODE="$tuiRootMode"
fi
# Real-root jobs use process-backed units because the sandbox has no user manager.
mkdir -p "$workdir/systemd-bin" "$workdir/systemd-state"
cp "$srcRoot/nix/fake-systemd.py" "$workdir/systemd-bin/systemd-run"
chmod +x "$workdir/systemd-bin/systemd-run"
patchShebangs "$workdir/systemd-bin/systemd-run"
ln -s systemd-run "$workdir/systemd-bin/systemctl"
export TEST_SYSTEMD_STATE="$workdir/systemd-state"
export PATH="$workdir/systemd-bin:$PATH"
# Child processes also load TS; CLI flags alone are not inherited. Serialize to
# avoid timer-test starvation from source transformation and native subprocesses.
export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--experimental-transform-types"
rootTracePreload="${fixtureRoot}/worker-trace-preload.mjs"
export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--import=$rootTracePreload"
node --experimental-transform-types --test \
  --test-name-pattern="direct and escalated guidance" \
  "$workdir/tui-runtime/subagent/guidance-integration.test.ts"
node --experimental-transform-types --test \
  "$workdir/tui-runtime/subagent/pi-auto-bootstrap-effects.test.ts"
runtimeTests=(
  background-job/adopted-dead-cleanup.test.ts
  subagent/pi-auto-goal-host.test.ts
  subagent/pi-auto-goal-manager.test.ts
  subagent/pi-auto-goal-clear-manager.test.ts
  shared/tool-result-text.test.ts
  subagent/guidance.test.ts
  subagent/guidance-machine.test.ts
  subagent/guidance-handle.test.ts
  subagent/guidance-render.test.ts
  shared/task-presentation.test.ts
  fetch/backend.test.ts
  subagent/verification-machine.test.ts
  subagent/verification-projection-machine.test.ts
  subagent/acceptance.test.ts
  subagent/acceptance-adversarial.test.ts
  subagent/acceptance-manager.test.ts
  subagent/state-root.test.ts
  subagent/launch-record.test.ts
  subagent/initial-dispatch-recovery.test.ts
  subagent/acceptance-amendment-recovery.test.ts
  subagent/acceptance-amendment-recovery-machine.test.ts
  subagent/launch-record-machine.test.ts
  subagent/launch-commit-machine.test.ts
  subagent/native-launch-machine.test.ts
  subagent/native-lifecycle-machine.test.ts
  subagent/native-reap-policy-machine.test.ts
  subagent/native-lifecycle-control-machine.test.ts
  subagent/native-lifecycle-publication-machine.test.ts
  subagent/native-lifecycle-goal-machine.test.ts
  subagent/native-lifecycle-observation-machine.test.ts
  subagent/task-name-machine.test.ts
  subagent/launch-record-manager.test.ts
  subagent/tui-launch-process.test.ts
  subagent/launch-pane-recovery.test.ts
  subagent/launch-dispatch.test.ts
  subagent/tui-names.test.ts
  subagent/canonical-names.test.ts
  subagent/task-name-store.test.ts
  subagent/task-name-contention.test.ts
  subagent/canonical-runtime.test.ts
  subagent/worker-alias-projection.test.ts
  subagent/group-wait.test.ts
  subagent/tui-native-observe.test.ts
  subagent/group-retention.test.ts
  subagent/retained-goal-lookups.test.ts
  shared/worker-leftovers.test.ts
  shared/worker-job-cleanup-machine.test.ts
  subagent/native-owner-lock.test.ts
  subagent/native-foreign-persistence.test.ts
  subagent/native-owner-lease.test.ts
  shared/worktree-lock.test.mjs
  shared/worktree-provision-machine.test.mjs
  shared/worktree-registry.test.mjs
  subagent/tui-descendants.test.ts
  subagent/operator-mode.test.ts
  subagent/task-inventory.test.ts
  subagent/readonly-inventory.test.ts
  subagent/prompt-group.test.ts
  subagent/completion.test.ts
  subagent/tui-worker-jobs.test.ts
  subagent/tui-worker-protocol.test.ts
  subagent/tui-worker-client-progress.test.ts
  subagent/managed-goal.test.ts
  subagent/tui-worker-server.test.ts
  subagent/worker-turn-machine.test.ts
  subagent/worker-evidence-machine.test.ts
  subagent/worker-cleanup-machine.test.ts
  subagent/live-conversation.test.ts
  subagent/retained-conversation.test.ts
  subagent/tui-worker-reap.test.ts
  subagent/worktree-reap-manager.test.ts
  subagent/merged-reap-manager.test.ts
  subagent/dead-worker-resume.test.ts
  subagent/goal-attempt-reap.test.ts
  subagent/tui-worker-tmux-reap-policy.test.ts
  subagent/tui-worker-extension.test.ts
  subagent/tui-worker-idle.test.ts
  subagent/goal-parent-notification.test.ts
  subagent/goal-parent-notification-machine.test.ts
  subagent/model-inactivity.test.ts
  subagent/model-inactivity-machine.test.ts
  subagent/headless-owner-machine.test.ts
  subagent/headless-launch-machine.test.ts
  subagent/headless-group-machine.test.ts
  subagent/headless-concurrency-machine.test.ts
  subagent/headless-identity-machine.test.ts
  subagent/headless-delivery-machine.test.ts
  subagent/headless-child-machine.test.ts
  subagent/headless-control-machine.test.ts
  subagent/headless-admission-machine.test.ts
  subagent/headless-foreground.test.ts
  subagent/result-report.test.ts
  subagent/late-session-start.test.ts
  subagent/schema.test.ts
  subagent/session-source.test.ts
  subagent/tui-worker-seal.test.ts
  subagent/tui-worker-tmux.test.ts
  subagent/retained-session.test.ts
  subagent/tui-root-wait.test.ts
  subagent/tui-root-progress.test.ts
  subagent/tui-root-diagnostics.test.ts
  subagent/tui-root-observe.test.ts
  subagent/tui-root.test.ts
  subagent/tui-root-reload.test.ts
)
runtimePaths=()
for file in "${runtimeTests[@]}"; do
  runtimePaths+=("$workdir/tui-runtime/$file")
done
# The compiled Bun Pi used here segfaults now and then (#96). Production runs the Node build.
# Rerun only when the log shows that crash, so a real failure still fails at once. It crashed
# twice in a row on 2026-12-13, so allow three runs.
runtimeLog="$workdir/runtime-tests.log"
for runtimeAttempt in 1 2 3; do
  if node --experimental-transform-types --test --test-concurrency=1 "${runtimePaths[@]}" \
    2>&1 | tee "$runtimeLog"; then
    break
  fi
  grep -q "Bun has crashed" "$runtimeLog" || exit 1
  if [ "$runtimeAttempt" -eq 3 ]; then
    echo "Bun crashed in all three runtime test runs (#96)."
    exit 1
  fi
  echo "Bun crashed in the runtime tests (#96). Running them again."
done

node "$fixtureRoot/assertions.mjs" \
  "$workdir/out/subagent/parallel-result.js" \
  "$workdir/out/subagent/backend.js" \
  "$workdir/out/shared/agentsh-mode.js" \
  "$workdir/out/subagent/background.js" \
  "$workdir/out/subagent/foreground-handoff.js" \
  "$workdir/out/subagent/result-artifact.js" \
  "$workdir/out/subagent/permission-relay.js" \
  "$workdir/out/shared/subagent-permission.js" \
  "$workdir/out/subagent/permission-proxy.js"
for bundle in "$sandboxOnlyBundle" "$subagentOnlyBundle"; do
  test "$(jq '[.pi.extensions[] | select(. == "subagent")] | length' "$bundle/package.json")" -eq 1
  test "$(jq '[.pi.extensions[] | select(. == "subagent-finalizer")] | length' \
    "$bundle/package.json")" -eq 1
  test "$(jq '[.pi.extensions[] | select(. == "background-job")] | length' \
    "$bundle/package.json")" -eq 1
  test -f "$bundle/background-job/index.ts"
  test -f "$bundle/subagent/index.ts"
  test -f "$bundle/subagent/background.ts"
  test -f "$bundle/subagent/control.ts"
  test -f "$bundle/subagent/foreground-handoff.ts"
  test -f "$bundle/subagent/model-inactivity.ts"
  test -f "$bundle/subagent/native-rpc.ts"
  test -f "$bundle/subagent/permission-proxy.ts"
  test -f "$bundle/subagent/permission-relay.ts"
  test -f "$bundle/subagent/result-artifact.ts"
  test -f "$bundle/subagent-finalizer/index.ts"
  test -f "$bundle/shared/agentsh-mode.ts"
  # Narrow bundles include implementation-only worktree dependencies, not workflows.
  test -f "$bundle/workflows/worktree/git.ts"
  test -f "$bundle/workflows/worktree/settings.ts"
  test ! -e "$bundle/workflows/index.ts"
  test ! -e "$bundle/progress/index.ts"
  test "$(jq '[.pi.extensions[] | select(. == "workflows")] | length' "$bundle/package.json")" -eq 0
done
# The Pi Auto host runs the goal worker, which loads workflows and progress at runtime.
test -f "$piAutoBundle/workflows/index.ts"
test -f "$piAutoBundle/workflows/goal/goal.ts"
test -f "$piAutoBundle/progress/index.ts"
test "$(jq '[.pi.extensions[] | select(. == "workflows")] | length' \
  "$piAutoBundle/package.json")" -eq 0
test "$(jq '[.pi.extensions[] | select(. == "progress")] | length' \
  "$piAutoBundle/package.json")" -eq 0
test "$(jq '[.pi.extensions[] | select(. == "sandbox")] | length' \
  "$sandboxOnlyBundle/package.json")" -eq 1
test "$(jq '[.pi.extensions[] | select(. == "sandbox")] | length' \
  "$subagentOnlyBundle/package.json")" -eq 0
touch "$out"

node --test "$workdir/out/subagent/native-task-machine.test.js"
