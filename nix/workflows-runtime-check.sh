# Usage: source workflows-runtime-check.sh SOURCE PI_PACKAGE BUNDLE WORKFLOWS_ONLY SUBAGENT_ONLY SDK
set -euo pipefail

source_root=$1
pi_package=$2
bundle=$3
workflows_only=$4
subagent_only=$5
export PI_WORKFLOWS_TEST_SDK=$6

test -f "$bundle/workflows/index.ts"
test -f "$bundle/workflows/goal/LICENSE"
test -f "$bundle/workflows/worktree/LICENSE"
export HOME="$TMPDIR/home"
export PI_CODING_AGENT_DIR="$HOME/agent"
export PI_TUI_WORKER_STATE_ROOT="$TMPDIR/tui-worker-state"
export PI_OFFLINE=1
export NODE_PATH=
mkdir -p "$PI_CODING_AGENT_DIR" "$PI_TUI_WORKER_STATE_ROOT"
# All Git mutations and removals are confined to disposable repositories.
# Fixture hooks prohibit use of the live ownership registry.
tests=(
  shared/goal-lifecycle-machine.test.ts
  shared/goal-admission-policy.test.ts
  shared/goal-restore-policy.test.ts
  shared/worker-interrupt-context.test.ts
  shared/goal-runtime-policy.test.ts
  shared/goal-completion-policy.test.ts
  shared/worktree-completion.test.ts
  shared/worktree-completion-machine.test.ts
  shared/worktree-reap-machine.test.ts
  shared/merged-worktree-reap-machine.test.ts
  shared/merged-worktree-reap.test.ts
  shared/worktree-reap-plan-machine.test.ts
  shared/worktree-host-machine.test.ts
  shared/worktree-host-inspection-machine.test.ts
  shared/worktree-physical-identity.test.ts
  shared/process-quit.test.ts
  shared/upgrade-floor.test.ts
  shared/worktree-completion.integration.test.mjs
  shared/worktree-reap.integration.test.mjs
  shared/automatic-worktrees.integration.test.mjs
  shared/subagent-worktrees-metadata.test.mjs
  workflows/worktree-completion-service.test.mjs
  workflows/worktree-goal-provenance.test.ts
  workflows/delegated-service.test.mjs
  workflows/worktree/repositories.test.ts
  workflows/worktree/session-machine.test.ts
  workflows/worktree/session.test.ts
  workflows/worktree/operation-machine.test.ts
  workflows/worktree/command-machine.test.ts
  workflows/worktree/command-runtime.test.ts
  workflows/worktree/add-machine.test.ts
  workflows/worktree/add-flow.test.ts
  workflows/delegated-goals.test.ts
  workflows/human-goal-forget.test.ts
  subagent/pi-auto-goal-clear.test.ts
  workflows/delegated-goal-machine.test.ts
  workflows/delegated-goal-control.test.ts
  workflows/delegated-goal-observation.test.ts
  workflows/saved-goal-notifications.test.ts
  workflows/saved-goal-tasks.test.ts
  workflows/goal-story.test.ts
  workflows/goal-story-machine.test.ts
  workflows/goal-planning.test.ts
  workflows/goal-review.test.ts
  workflows/goal-review-worker.test.ts
  workflows/goal-questions-machine.test.ts
  workflows/goal-review-registration-machine.test.ts
  questionnaire/goal-attachments.test.mjs
  workflows/delegated-child.test.mjs
  workflows/delegated-child-machine.test.ts
  workflows/goal-limits.test.mjs
  workflows/goal/goal-policy-machine.test.ts
  workflows/goal/goal-boundary-machine.test.ts
  workflows/goal/goal-run-machine.test.ts
  workflows/goal/workflow-mutex-machine.test.ts
  workflows/goal/managed-run-machine.test.ts
  workflows/goal/wait.test.ts
  workflows/goal/prompt-machine.test.ts
  workflows/goal/goal-wait-machine.test.ts
  workflows/goal/short-text.test.ts
  workflows/goal/task-context.test.ts
  workflows/goal/tools-cleanup.test.ts
  workflows/goal/merged-pr-worktree.test.ts
  workflows/goal/pr-record-machine.test.ts
  workflows/goal/settings.test.ts
  workflows/goal/repositories.test.ts
  workflows/goal/host-publication-gate.test.ts
  workflows/delegated-restore.test.mjs
  subagent/goal-policy.test.ts
  subagent/coordinator-role.test.ts
  subagent/goal-executor.test.ts
  subagent/goal-reload.test.ts
  subagent/goal-pause-race.test.ts
  subagent/goal-completion.test.ts
  subagent/pi-auto-goal-receipt.test.ts
  subagent/pi-auto-goal-environment.test.ts
)
for i in "${!tests[@]}"; do
  tests[$i]="$source_root/${tests[$i]}"
done
# Match Pi's genuine SDK aliases for raw Node fixtures as well as loaded extensions.
cat >"$TMPDIR/workflows-sdk-resolver.mjs" <<'JS'
import { registerHooks } from "node:module";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const sdk = process.env.PI_WORKFLOWS_TEST_SDK;
const aliases = new Map();
for (const scope of ["@earendil-works", "@mariozechner"]) {
  for (const name of ["pi-coding-agent", "pi-agent-core", "pi-tui"]) {
    const root = name === "pi-coding-agent" ? sdk :
      join(sdk, "node_modules", "@earendil-works", name);
    aliases.set(`${scope}/${name}`, join(root, "dist/index.js"));
  }
  for (const [suffix, entry] of [
    ["", "compat"], ["/compat", "compat"], ["/models", "models"],
    ["/oauth", "oauth"], ["/providers/all", "providers/all"],
  ]) aliases.set(`${scope}/pi-ai${suffix}`,
    join(sdk, "node_modules/@earendil-works/pi-ai/dist", `${entry}.js`));
}
for (const name of ["typebox", "@sinclair/typebox"]) {
  for (const [suffix, entry] of [
    ["", "index"], ["/compile", "compile/index"], ["/value", "value/index"],
  ])
    aliases.set(`${name}${suffix}`, join(sdk, "node_modules/typebox/build", `${entry}.mjs`));
}
registerHooks({
  resolve(specifier, context, next) {
    const file = aliases.get(specifier);
    let target = file ? pathToFileURL(file).href : specifier;
    if (specifier.startsWith(".") && specifier.endsWith(".js") &&
        context.parentURL?.startsWith("file:")) {
      const runtime = new URL(specifier, context.parentURL);
      const source = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (!existsSync(runtime) && existsSync(source))
        target = pathToFileURL(realpathSync(source)).href;
    }
    const resolved = next(target, context);
    return resolved.format === "json" && !Object.hasOwn(context.importAttributes, "type")
      ? { ...resolved, importAttributes: { ...context.importAttributes, type: "json" } }
      : resolved;
  },
});
JS
node --experimental-transform-types --import "$TMPDIR/workflows-sdk-resolver.mjs" \
  --import "$source_root/tests/taskwarrior-store-fixture.ts" --test "${tests[@]}"
probe="$source_root/tests/package-load.mjs"
timeout 150s node "$probe" "$pi_package/bin/pi" \
  "$bundle/index.ts" --expect goal worktree tasks !background
test -f "$workflows_only/subagent/tui-names.ts"
test ! -f "$workflows_only/subagent/index.ts"
test -f "$workflows_only/progress/progress-state.ts"
test ! -f "$workflows_only/progress/index.ts"
timeout 150s node "$probe" "$pi_package/bin/pi" \
  "$workflows_only/index.ts" --expect goal worktree !tasks
timeout 150s node "$probe" "$pi_package/bin/pi" \
  "$subagent_only/index.ts" --expect tasks background-jobs !background !goal !worktree
timeout 90s node "$source_root/tests/pi-auto-goal/guarded-host-runtime.mjs" \
  "$pi_package/bin/pi" "$bundle/index.ts" "$(command -v bash)"
printf 'Worktree and Goal commands registered in the actual immutable Pi runtime.\n' >"$out"
