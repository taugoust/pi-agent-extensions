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
# Background jobs start in user units. The sandbox has no systemd user manager, so a
# process-backed stand-in plays systemd-run and systemctl, as in the background-job check.
mkdir -p "$TMPDIR/systemd-bin" "$TMPDIR/systemd-state"
cp "$source_root/nix/fake-systemd.py" "$TMPDIR/systemd-bin/systemd-run"
chmod +x "$TMPDIR/systemd-bin/systemd-run"
patchShebangs "$TMPDIR/systemd-bin/systemd-run"
ln -s systemd-run "$TMPDIR/systemd-bin/systemctl"
export TEST_SYSTEMD_STATE="$TMPDIR/systemd-state"
export PATH="$TMPDIR/systemd-bin:$PATH"
node "$TMPDIR/src/spec/run.mjs" "$model" "--$mode" --sandbox --out "$out"
