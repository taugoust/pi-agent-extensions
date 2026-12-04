# Usage: source lifecycle-quint-check.sh SOURCE
set -euo pipefail

source_root=$1
export HOME="$TMPDIR/home"
mkdir -p "$HOME" "$TMPDIR/lifecycle"
cp "$source_root/spec/lifecycle/"* "$TMPDIR/lifecycle/"
chmod -R u+w "$TMPDIR/lifecycle"
node "$TMPDIR/lifecycle/check.mjs" --out "$out"
