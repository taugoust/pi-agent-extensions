set -euo pipefail
export HC_BIN HERDR_BIN HC_ADDRESS HERDR_PANE_ID
HC_BIN=$(command -v hc)
HERDR_BIN=$(command -v herdr)
trap 'herdr server stop; hc server stop' EXIT
env -u HC_SOCKET XDG_RUNTIME_DIR="$PWD/hc-runtime" hc server start
exec 3< <(herdr --session check server 2>&1)
while read -r -u 3 line && [ "$line" != "api socket: $HERDR_SOCKET_PATH" ]; do :; done
HC_ADDRESS=$(hc run --json --bg --no-parent --outlive-parent -- "$(command -v cat)" |
  jq -r .address)
HERDR_PANE_ID=$(herdr workspace create --label check | jq -r .result.root_pane.pane_id)
herdr pane split "$HERDR_PANE_ID" --direction right >/dev/null
node --test --test-concurrency=1 "$@"
