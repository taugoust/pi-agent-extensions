#!/usr/bin/env bash
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
pi=${1:?Pass the immutable Pi runtime binary}
bundle=${2:?Pass the immutable extension bundle}
launcher=${3:?Pass the immutable private profile worker launcher}
pae=${PAE_WORKTREE:?Set the candidate pi-agent-extensions checkout}
paseo=${PASEO_WORKTREE:?Set the candidate Paseo checkout}
bridge=${BRIDGE_WORKTREE:?Set the candidate bridge checkout}
runtime=${XDG_RUNTIME_DIR:?Set the systemd user runtime directory}
dbus=${DBUS_SESSION_BUS_ADDRESS:?Set the systemd user bus address}
root=$(mktemp -d /tmp/p-XXX)
socket="$root/tmux.sock"
bridge_runtime="$root/runtime"
paseo_runtime="$runtime"
node=$(readlink -f "$(command -v node)")
node22=/nix/store/g6sw5j5mggzyrfay7r8xd8i2wkkmkw35-nodejs-22.24.0/bin/node
task_bin=${TASK_BIN:-/nix/store/c18y0vps5dj2g1drx8dbhiimxlgzniqp-taskwarrior-2.6.2/bin/task}
[[ -x "$task_bin" ]] || {
  printf 'Taskwarrior executable is unavailable: %s\n' "$task_bin" >&2
  exit 1
}
paseo_cli=/nix/store/qxwqwyljccq64kzm6j93mb0inwky1xn5-paseo-0.22.0/bin/paseo
paseo_store=/nix/store/qxwqwyljccq64kzm6j93mb0inwky1xn5-paseo-0.22.0/lib/paseo
bash=$(readlink -f "$(command -v bash)")

store_source() {
  local worktree=$1 name=$2 staging="$root/source-$2"
  mkdir -p "$staging"
  git -C "$worktree" archive HEAD | tar -x -C "$staging"
  if [[ "$name" == "pi-agent-extensions-private-e2e" ]]; then
    cp \
      "$repo/tests/subagent-profiles-native-fixture.ts" \
      "$repo/tests/dedicated-coordinator-native-probe.ts" \
      "$staging/tests/"
    cat >"$staging/index.ts" <<'TS'
import subagent from "./subagent/index.ts";
import worker from "./subagent/tui-worker-extension.ts";
export default async function (pi) {
  await subagent(pi);
  await worker(pi);
}
TS
  elif [[ "$worktree" == "$bridge" ]]; then
    mkdir -p "$staging/node_modules/@taugoust"
    ln -s /nix/store/f42waf93g0pm3zsmbmb18naz6v6wknzq-pi-terminal-0.1.0 \
      "$staging/node_modules/@taugoust/pi-terminal"
    chmod 700 "$staging/shim/pi-paseo-shim.js"
    "$node" --input-type=module - "$staging/extension/index.ts" <<'JS' || return $?
import { readFileSync, writeFileSync } from "node:fs";
const file = process.argv[2];
const socketPathBefore = `  const dir = process.env.XDG_RUNTIME_DIR
    ? path.join(process.env.XDG_RUNTIME_DIR, "pi-paseo")
    : path.join(os.homedir(), ".pi", "paseo-bridge");`;
const socketPathAfter = `  const bridgeRuntimeDir =
    process.env.PASEO_E2E_BRIDGE_RUNTIME_DIR || process.env.XDG_RUNTIME_DIR;
  const dir = bridgeRuntimeDir
    ? path.join(bridgeRuntimeDir, "pi-paseo")
    : path.join(os.homedir(), ".pi", "paseo-bridge");`;
function replaceOnce(source, before, after, label) {
  if (source.split(before).length !== 2) throw new Error(`Expected one ${label} path`);
  return source.replace(before, after);
}
let source = readFileSync(file, "utf8");
source = replaceOnce(source, socketPathBefore, socketPathAfter, "bridge");
writeFileSync(file, source);
const shimFile = file.replace("/extension/index.ts", "/shim/pi-paseo-shim.js");
let shim = readFileSync(shimFile, "utf8");
shim = replaceOnce(shim, socketPathBefore, socketPathAfter, "shim");
writeFileSync(shimFile, shim);
JS
  fi
  nix store add-path --name "$name" "$staging"
}

pae_source=$(store_source "$pae" pi-agent-extensions-private-e2e)
paseo_source=$(store_source "$paseo" paseo-private-e2e)
bridge_source=$(store_source "$bridge" paseo-bridge-private-e2e)
mkdir -p "$root/bin"
launcher_source=$(nix store add-file --name pi-profiles-test-worker-launcher \
  "$repo/nix/subagent-profiles-check/launcher.sh")
cat >"$root/bin/pi-profiles-test-worker" <<EOF
#!$bash
source "$launcher_source" "$pi" "$pae_source/tests/subagent-profiles-native-fixture.ts" "\$@"
EOF
chmod 700 "$root/bin/pi-profiles-test-worker"
launcher=$(nix store add-file --name pi-profiles-test-worker "$root/bin/pi-profiles-test-worker")
pae_sha=$(git -C "$pae" rev-parse HEAD)
paseo_sha=$(git -C "$paseo" rev-parse HEAD)
bridge_sha=$(git -C "$bridge" rev-parse HEAD)
expected_bridge_sha=${EXPECTED_BRIDGE_SHA:-d48b07bb4c1fe733013b123f69a2230594067bec}
[[ "$bridge_sha" == "$expected_bridge_sha" ]] || {
  printf 'Unexpected bridge source head %s\n' "$bridge_sha" >&2
  exit 1
}
paseo_home="$root/home/.paseo"
agent_dir="$root/home/.pi/agent"
paseo_port=$(
  "$node" --input-type=module <<'JS'
import net from "node:net";
const server = net.createServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
console.log(server.address().port);
server.close();
JS
)
mkdir -p \
  "$root/home" "$root/tmux" "$root/bin" "$root/releases" \
  "$bridge_runtime" "$paseo_home" "$agent_dir/extensions"
chmod 700 "$root/home" "$root/tmux" "$bridge_runtime" "$paseo_home" "$root/home/.pi" "$agent_dir" \
  "$agent_dir/extensions"
touch "$root/consumer-trace.log" "$root/bridge-trace.log"
chmod 600 "$root/consumer-trace.log" "$root/bridge-trace.log"
cat >"$agent_dir/extensions/offline-profile-provider.ts" <<'TS'
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
const ids = [
  "parent", "gpt-6-astra", "gpt-6.1-sol", "gpt-6-luna", "scout-v1",
  "worker-v1", "reviewer-v1", "oracle-v1", "changed-v2",
];
const models = (provider: string) => ids.map((id) => ({
  id, name: id, reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 4096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, provider,
}));
export default function (pi: any) {
  for (const provider of ["offline-profile-fixture", "offline-routing-fixture"]) {
    pi.registerProvider(provider, {
      api: "offline-profile-fixture",
      apiKey: "private-offline-fixture",
      baseUrl: "http://127.0.0.1:1",
      models: models(provider),
      streamSimple(model: any) {
        const stream = createAssistantMessageEventStream();
        const message = {
          role: "assistant", api: model.api, provider: model.provider, model: model.id,
          timestamp: Date.now(),
          stopReason: "stop",
          content: [{ type: "text", text: "Private offline provider" }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
        queueMicrotask(() => {
          stream.push({ type: "start", partial: message });
          stream.push({ type: "done", reason: "stop", message });
          stream.end(message);
        });
        return stream;
      },
    });
  }
}
TS

cat >"$root/native-consumer-loader.mjs" <<'JS'
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
const source = process.env.PASEO_CONSUMER_SOURCE_ROOT;
const server = `${source}/packages/server/src/server/agent/providers/pi`;
const modules = new Map([
  ["/providers/pi/agent.js", `${server}/agent.ts`],
  ["/providers/pi/extensions/host.js", `${server}/extensions/host.ts`],
  ["/pi-subagents/index.js", `${server}/extensions/pi-subagents/index.ts`],
  [
    "/pi-subagents/native-subagent-links.js",
    `${server}/extensions/pi-subagents/native-subagent-links.ts`,
  ],
  ["/pi-subagents/presentation.js", `${server}/extensions/pi-subagents/presentation.ts`],
]);
const candidates = new Map();
const originalUrls = new Map();
function candidateFor(url) {
  return [...modules].find(([suffix]) => url.endsWith(suffix));
}
function candidateUrl(suffix, candidate, originalUrl) {
  const url = `paseo-private://candidate${suffix}`;
  candidates.set(url, candidate);
  originalUrls.set(url, originalUrl);
  return { url, shortCircuit: true };
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    const originalParent = originalUrls.get(context.parentURL);
    if (originalParent) {
      const target = specifier.startsWith(".")
        ? new URL(specifier, originalParent).href
        : specifier;
      if (target.startsWith("file:")) {
        const candidate = candidateFor(target);
        if (candidate) return candidateUrl(candidate[0], candidate[1], target);
      }
      return nextResolve(target, { ...context, parentURL: originalParent });
    }
    const resolved = nextResolve(specifier, context);
    const candidate = candidateFor(resolved.url);
    return candidate
      ? candidateUrl(candidate[0], candidate[1], resolved.url)
      : resolved;
  },
  load(url, context, nextLoad) {
    const candidate = candidates.get(url);
    if (!candidate) return nextLoad(url, context);
    const candidateSource = readFileSync(candidate, "utf8");
    return {
      format: "module",
      source: stripTypeScriptTypes(candidateSource, { mode: "transform" }),
      shortCircuit: true,
    };
  },
});
JS

cat >"$paseo_home/config.json" <<EOF
{
  "version": 1,
  "daemon": { "listen": "127.0.0.1:$paseo_port", "relay": { "enabled": false } },
  "features": { "dictation": { "enabled": false }, "voiceMode": { "enabled": false } }
}
EOF

cat >"$root/bin/systemd-run" <<EOF
#!/bin/sh
export XDG_RUNTIME_DIR="$runtime"
exec /run/current-system/sw/bin/systemd-run "\$@"
EOF
chmod 700 "$root/bin/systemd-run"
cat >"$root/bin/pi-launcher-logged" <<EOF
#!/bin/sh
export PATH="$(dirname "$node"):$(dirname "$task_bin"):/run/current-system/sw/bin:\${PATH:-}"
exec $launcher "\$@" --extension "$bridge_source/extension/index.ts" \
  2>>"\$PI_TUI_WORKER_STATE_ROOT/pi-launcher.stderr"
EOF
chmod 700 "$root/bin/pi-launcher-logged"
launcher=$(nix store add-file --name pi-profiles-test-worker-logged "$root/bin/pi-launcher-logged")

stop_paseo() {
  local stop_path="$(dirname "$paseo_cli"):/run/current-system/sw/bin"
  env -i HOME="$root/home" PASEO_HOME="$paseo_home" PATH="$stop_path" \
    LANG=C.UTF-8 "$paseo_cli" daemon stop --home "$paseo_home" --json >/dev/null 2>&1 || true
}
trap stop_paseo EXIT
paseo_path="$(dirname "$node22"):$(dirname "$node"):$(dirname "$task_bin"):"
paseo_path+="$(dirname "$paseo_cli"):$(dirname "$pi"):/run/current-system/sw/bin"
env -i HOME="$root/home" PASEO_HOME="$paseo_home" \
  NODE_OPTIONS="--experimental-strip-types --import=$root/native-consumer-loader.mjs" \
  PASEO_CONSUMER_SOURCE_ROOT="$paseo_source" \
  PASEO_E2E_BRIDGE_RUNTIME_DIR="$bridge_runtime" \
  PI_CODING_AGENT_DIR="$agent_dir" \
  PI_COMMAND="$bridge_source/shim/pi-paseo-shim.js" \
  XDG_RUNTIME_DIR="$paseo_runtime" PATH="$paseo_path" LANG=C.UTF-8 \
  "$paseo_cli" daemon start --home "$paseo_home" --timeout 30 --json \
  >"$root/paseo-daemon.log" 2>&1 || {
  cat "$root/paseo-daemon.log"
  exit 1
}

cat >"$root/setup.txt" <<EOF
root=$root
socket=$socket
paseoHome=$paseo_home
paseoHost=127.0.0.1:$paseo_port
paseoStore=$paseo_store
pi=$pi
bundle=$bundle
launcher=$launcher
paeSource=$pae_source
paeSourceSha=$pae_sha
paseoSource=$paseo_source
paseoSourceSha=$paseo_sha
bridgeSource=$bridge_source
bridgeSourceSha=$bridge_sha
EOF

private_tmux() {
  local private_path="$root/bin:$(dirname "$node"):$(dirname "$task_bin"):"
  private_path+="$(dirname "$pi"):/run/current-system/sw/bin"
  env -i HOME="$root/home" TMUX_TMPDIR="$root/tmux" PASEO_HOME="$paseo_home" \
    PASEO_HOST="127.0.0.1:$paseo_port" PASEO_CLI="$paseo_cli" \
    PASEO_E2E_HOLD_CHILD=1 PASEO_E2E_RELEASE_ROOT="$root/releases" \
    PASEO_E2E_REAP_HISTORY_ROOT="$root/releases" \
    PASEO_E2E_BRIDGE_RUNTIME_DIR="$bridge_runtime" \
    PI_PASEO_BRIDGE_DEBUG=1 PI_PASEO_BRIDGE_FORCE=1 PI_PASEO_BRIDGE_IMPORT_SESSIONS=1 \
    PI_PASEO_BRIDGE_GENERATE_TITLES=0 PI_PASEO_BRIDGE_NO_TITLE=1 \
    XDG_RUNTIME_DIR="$paseo_runtime" DBUS_SESSION_BUS_ADDRESS="$dbus" \
    PATH="$private_path" LANG=C.UTF-8 tmux -S "$socket" -f /dev/null "$@"
}
private_tmux new-session -d -s acceptance sleep 300
private_tmux set-option -g remain-on-exit on

profile_path="$root/bin:$(dirname "$node"):$(dirname "$task_bin"):$(dirname "$pi")"
profile_path+=":/run/current-system/sw/bin"
cat >"$root/bin/run-profile-e2e" <<EOF
#!/usr/bin/env bash
set +e
env -i HOME="$root/home" PASEO_HOME="$paseo_home" \
  PASEO_HOST="127.0.0.1:$paseo_port" PASEO_CLI="$paseo_cli" \
  PASEO_E2E_HOLD_CHILD=1 PASEO_E2E_RELEASE_ROOT="$root/releases" \
  PASEO_E2E_REAP_HISTORY_ROOT="$root/releases" \
  PASEO_E2E_BRIDGE_RUNTIME_DIR="$bridge_runtime" \
  PI_PASEO_BRIDGE_DEBUG=1 \
  PI_PROFILE_TEST_BRIDGE_EXTENSION="$bridge_source/extension/index.ts" \
  PI_PASEO_BRIDGE_FORCE=1 PI_PASEO_BRIDGE_IMPORT_SESSIONS=1 \
  PI_PASEO_BRIDGE_GENERATE_TITLES=0 PI_PASEO_BRIDGE_NO_TITLE=1 \
  TMUX="\$TMUX" TMUX_PANE="\$TMUX_PANE" TMPDIR="$root" \
  TMUX_TMPDIR="$root/tmux" XDG_RUNTIME_DIR="$paseo_runtime" \
  DBUS_SESSION_BUS_ADDRESS="$dbus" PATH="$profile_path" LANG=C.UTF-8 \
  PROFILE_SKIP_BUN_LOCK_PROBE=1 PROFILE_ACCEPTANCE_KEEP=1 \
  PROFILE_NATIVE_ACCEPTANCE_ONLY=1 PI_PROFILE_TEST_EXTENSION_ROOT="$pae_source" \
  PI_PROFILE_TEST_SOURCE_ROOT="$pae_source" PI_PROFILE_TEST_PI="$pi" \
  PI_TUI_WORKER_LAUNCHER="$launcher" PI_TUI_WORKER_LAUNCH_MODE=none \
  timeout 240s "$node" "$repo/tests/subagent-profiles-native.mjs" "$pi" \
  >"$root/result.log" 2>&1
rc=\$?
echo "\$rc" >"$root/exit"
tmux -S "$socket" wait-for -S acceptance-done
EOF
chmod 700 "$root/bin/run-profile-e2e"
private_tmux new-window -d -t acceptance -n profile-e2e "$root/bin/run-profile-e2e"
"$node22" "$repo/tests/private-paseo-native-view-probe.mjs" "$root" "$paseo_store" \
  "$paseo_port" >"$root/paseo-native-view.log" 2>&1 &
probe_pid=$!
wait_path="$(dirname "$node"):$(dirname "$pi"):/run/current-system/sw/bin"
env -i HOME="$root/home" PATH="$wait_path" LANG=C.UTF-8 \
  timeout 250s tmux -S "$socket" wait-for acceptance-done || true
probe_status=0
wait "$probe_pid" || probe_status=$?
if [[ "$probe_status" -ne 0 ]]; then
  touch "$root/releases/ALL"
  cat "$root/paseo-native-view.log"
  exit "$probe_status"
fi
printf 'Private E2E artifacts retained at %s\n' "$root"
cat "$root/result.log"
cat "$root/paseo-native-view.log"
if [[ -f "$root/paseo-daemon.log" ]]; then
  printf '\nPaseo daemon log %s\n' "$root/paseo-daemon.log"
  tail -n 40 "$root/paseo-daemon.log"
fi
exit "$(<"$root/exit")"
