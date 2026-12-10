#!/usr/bin/env bash
# Run the actual Pi driver in a private PTY/Tmux server. No user Tmux session is mutated.
set -euo pipefail

export PI_AUTO_GOAL_RUNTIME_SCRIPT=@PI_AUTO_GOAL_RUNTIME_SCRIPT@
export PI_AUTO_GOAL_PI_BIN=@PI_AUTO_GOAL_PI_BIN@
export PI_AUTO_GOAL_WORKFLOWS_EXTENSION=@PI_AUTO_GOAL_WORKFLOWS_EXTENSION@
export PI_AUTO_GOAL_SUBAGENT_EXTENSION=@PI_AUTO_GOAL_SUBAGENT_EXTENSION@
export PI_AUTO_GOAL_MOCK_PROVIDER=@PI_AUTO_GOAL_MOCK_PROVIDER@
export PI_AUTO_GOAL_WORKER_BIN=@PI_AUTO_GOAL_WORKER_BIN@
export PI_AUTO_GOAL_PI_AUTO_BIN=@PI_AUTO_GOAL_PI_AUTO_BIN@
export PI_AUTO_GOAL_AGENTSH_BIN=@PI_AUTO_GOAL_AGENTSH_BIN@
export PI_AUTO_GOAL_PROFILE_FILE=@PI_AUTO_GOAL_PROFILE_FILE@
export PI_AUTO_GOAL_SUDO_SHIM=@PI_AUTO_GOAL_SUDO_SHIM@
export PI_AUTO_GOAL_HELPER_RUNTIME=@PI_AUTO_GOAL_HELPER_RUNTIME@
export PI_AUTO_GOAL_BASH=@PI_AUTO_GOAL_BASH@
unset BASH_ENV ENV
runtime=$PI_AUTO_GOAL_RUNTIME_SCRIPT
evidence=${PI_AUTO_GOAL_EVIDENCE_DIR:-plans/pi-auto-goal/evidence}
: </dev/tty >/dev/tty 2>/dev/null || {
  echo 'pi-auto Goal integration needs a controlling PTY' >&2
  exit 1
}
mkdir -p "$evidence"
evidence=$(cd "$evidence" && pwd -P)
export PI_AUTO_GOAL_EVIDENCE_DIR="$evidence"
root=$(mktemp -d /tmp/pga-tmux.XXXXXXXX)
socket="$root/server.sock"
status="$root/exit-status"
log="$evidence/private-tmux-driver.log"
# shellcheck disable=SC2329 # Invoked indirectly by the EXIT/INT/TERM trap.
cleanup() {
  env -u TMUX -u TMUX_PANE -u BASH_ENV -u ENV \
    tmux -S "$socket" -f /dev/null kill-server >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM
printf -v command 'set +e; node %q >%q 2>&1; rc=$?; ' "$runtime" "$log"
# shellcheck disable=SC2016 # These are format strings evaluated by printf -v.
printf -v status_command 'printf "%%s\\n" "$rc" >%q; ' "$status"
# shellcheck disable=SC2016 # These are format strings evaluated by printf -v.
printf -v cleanup_command \
  'tmux -S %q kill-session -t pga-goal >/dev/null 2>&1 || true; exit "$rc"' "$socket"
command+="$status_command$cleanup_command"
printf -v pane_command '%q -c %q' "$PI_AUTO_GOAL_BASH" "$command"
env -u TMUX -u TMUX_PANE -u BASH_ENV -u ENV SHELL="$PI_AUTO_GOAL_BASH" \
  tmux -S "$socket" -f /dev/null new-session -d -s pga-goal -c /tmp "$pane_command"
set +e
env -u TMUX -u TMUX_PANE -u BASH_ENV -u ENV \
  tmux -S "$socket" -f /dev/null attach-session -t pga-goal
attach_status=$?
set -e
if [ ! -f "$status" ]; then
  cat "$log" >&2 || true
  exit "$attach_status"
fi
rc=$(<"$status")
cat "$log"
exit "$rc"
