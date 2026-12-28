# Usage: source launcher.sh PI FIXTURE [PI_ARGS...]
set -euo pipefail

pi=$1
fixture=$2
shift 2
# Tmux workers receive the caller's agent directory, not its arbitrary environment.
# Reconstruct only this fixture's disposable paths, not the server-global environment.
export HOME="$(dirname "${PI_CODING_AGENT_DIR:?}")"
fixture_root="$(dirname "$HOME")"
export TMPDIR="$fixture_root"
export XDG_CONFIG_HOME="$HOME/config"
export XDG_CACHE_HOME="$HOME/cache"
export PI_TUI_WORKER_STATE_ROOT="$fixture_root/worker-state"
export PROFILE_FIXTURE_LOG="$fixture_root/dispatch.jsonl"
extensions=()
arguments=()
while (($#)); do
  case "$1" in
  --extension)
    extensions+=("$2")
    shift 2
    ;;
  *)
    arguments+=("$1")
    shift
    ;;
  esac
done
entry=$(mktemp --tmpdir="$fixture_root" --suffix=.ts worker-entry.XXXXXX)
node --input-type=module - "$entry" "${extensions[@]}" "$fixture" <<'JS'
import { writeFileSync } from "node:fs";
const [entry, ...extensions] = process.argv.slice(2);
writeFileSync(entry,
  extensions.map((path, index) =>
    `import extension${index} from ${JSON.stringify(path)};\n`).join("") +
  "export default async function (pi) {\n" +
  extensions.map((_path, index) => `await extension${index}(pi);\n`).join("") +
  "}\n");
JS
exec "$pi" "${arguments[@]}" --no-extensions --extension "$entry" \
  2>>"$PROFILE_FIXTURE_LOG.stderr"
