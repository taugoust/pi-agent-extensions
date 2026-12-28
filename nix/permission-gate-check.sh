# Inputs: src is the extension source; fixtures contains the check fixtures.
set -euo pipefail

workdir="$TMPDIR/permission-gate-check"
mkdir -p "$workdir/src" "$workdir/out"
sources=(
  permission-gate/index.ts
  permission-gate/wire-machine.test.ts
  shared/subagent-permission-machine.test.ts
)
node "$IMPORT_CLOSURE" "$src" "${sources[@]}" >"$workdir/closure.files"
while IFS= read -r -d '' file; do
  mkdir -p "$workdir/src/$(dirname "$file")"
  cp "$src/$file" "$workdir/src/$file"
  case "$file" in
  *.ts | *.mts | *.cts) ;;
  *)
    mkdir -p "$workdir/out/$(dirname "$file")"
    cp "$workdir/src/$file" "$workdir/out/$file"
    chmod u+w "$workdir/out/$file"
    ;;
  esac
done <"$workdir/closure.files"
printf '%s\n' '{"type":"module"}' >"$workdir/src/package.json"
tsc \
  --noCheck \
  --skipLibCheck \
  --module nodenext \
  --moduleResolution nodenext \
  --rewriteRelativeImportExtensions \
  --target es2022 \
  --rootDir "$workdir/src" \
  --outDir "$workdir/out" \
  "${sources[@]/#/$workdir/src/}"

cp "$fixtures/check.test.mjs" "$workdir/test.mjs"

cd "$workdir"
# Keep the production preference reader; only the SDK directory lookup
# and Node's JSON-module loading are fixture boundaries here.
cp "$fixtures/fixture-hooks.mjs" fixture-hooks.mjs
export PI_CODING_AGENT_DIR="$workdir/agent"
mkdir -p "$PI_CODING_AGENT_DIR"
export NODE_OPTIONS="--import=$workdir/fixture-hooks.mjs"
node --test out/shared/subagent-permission-machine.test.js
node --test out/permission-gate/wire-machine.test.js
node test.mjs
touch "$out"
