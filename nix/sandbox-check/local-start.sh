# Usage: source local-start.sh; LOCAL_START_SOCKET names the fixture supervisor socket.
set -euo pipefail

token_file=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--control-token-file" ]; then
    token_file="$2"
    shift 2
    continue
  fi
  shift
done
if [ -n "${LOCAL_START_ARGS_FILE:-}" ]; then
  printf '%s\n' "$token_file" >"$LOCAL_START_ARGS_FILE"
fi
if [ "${LOCAL_START_FAIL:-0}" = "1" ]; then
  exit 1
fi
if [ -n "${LOCAL_START_COUNT_FILE:-}" ]; then
  start_count=0
  if [ -f "$LOCAL_START_COUNT_FILE" ]; then
    read -r start_count <"$LOCAL_START_COUNT_FILE"
  fi
  printf '%s\n' "$((start_count + 1))" >"$LOCAL_START_COUNT_FILE"
fi
if [ -n "$token_file" ]; then
  printf '%s' "${LOCAL_START_TOKEN:-fixture-owned-control-token}" >"$token_file"
  chmod 600 "$token_file"
  if [ -n "${LOCAL_START_MODE_FILE:-}" ]; then
    printf '%s %s\n' "$(stat -c %a "$(dirname "$token_file")")" \
      "$(stat -c %a "$token_file")" >"$LOCAL_START_MODE_FILE"
  fi
fi
printf '{"session_id":"%s","supervisor_sock":"unix://%s"}\n' \
  "${LOCAL_START_SESSION_ID:-sess-local-start}" "$LOCAL_START_SOCKET"
