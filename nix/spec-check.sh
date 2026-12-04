# Usage: source spec-check.sh SOURCE MODEL MODE
# MODE is "model" (model checks) or "diff" (differential tests against the real code).
set -euo pipefail

source_root=$1
model=$2
mode=$3
export HOME="$TMPDIR/home"
export GIT_AUTHOR_NAME=spec GIT_AUTHOR_EMAIL=spec@localhost
export GIT_COMMITTER_NAME=spec GIT_COMMITTER_EMAIL=spec@localhost
mkdir -p "$HOME"
cp -r "$source_root" "$TMPDIR/src"
chmod -R u+w "$TMPDIR/src"
node "$TMPDIR/src/spec/run.mjs" "$model" "--$mode" --sandbox --out "$out"
