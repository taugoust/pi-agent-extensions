set -euo pipefail

workdir="$TMPDIR/pi-memory-check"
srcdir="$workdir/src"
outdir="$workdir/out"
home_dir="$workdir/home"
tmp_dir="$workdir/tmp"
mkdir -p "$srcdir/memory" "$srcdir/shared" "$home_dir" "$workdir/state" "$tmp_dir"
cp "$SOURCE_ROOT"/memory/*.ts "$srcdir/memory/"
cp "$SOURCE_ROOT/shared/extension-defaults.ts" \
  "$SOURCE_ROOT/shared/extension-config-manifest.json" \
  "$SOURCE_ROOT/shared/model-tiers.ts" \
  "$SOURCE_ROOT/shared/session-routing.ts" \
  "$SOURCE_ROOT/shared/session-routing-machine.ts" "$srcdir/shared/"
printf '%s\n' '{"type":"module"}' >"$srcdir/package.json"

substituteInPlace "$srcdir/shared/extension-defaults.ts" \
  --replace-fail 'from "./extension-config-manifest.json";' \
  'from "./extension-config-manifest.json" with { type: "json" };'

mkdir -p "$srcdir/node_modules/@earendil-works/pi-coding-agent"
printf '%s\n' '{"type":"module","main":"./index.js"}' \
  >"$srcdir/node_modules/@earendil-works/pi-coding-agent/package.json"
printf '%s\n' 'export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;' \
  >"$srcdir/node_modules/@earendil-works/pi-coding-agent/index.js"

shopt -s nullglob
tests=("$srcdir"/memory/*.test.ts)
test "${#tests[@]}" -gt 0

tsc --noCheck --skipLibCheck --resolveJsonModule --rewriteRelativeImportExtensions \
  --module nodenext --moduleResolution nodenext --target es2022 \
  --rootDir "$srcdir" --outDir "$outdir" "${tests[@]}"
cp "$srcdir/package.json" "$outdir/package.json"
mkdir -p "$outdir/node_modules/@earendil-works"
cp -R "$srcdir/node_modules/@earendil-works/pi-coding-agent" \
  "$outdir/node_modules/@earendil-works/"

compiled_tests=()
for test_file in "${tests[@]}"; do
  relative=${test_file#"$srcdir/"}
  compiled="$outdir/${relative%.ts}.js"
  test -f "$compiled"
  compiled_tests+=("$compiled")
done

env -i \
  PATH="$PATH" \
  HOME="$home_dir" \
  PI_CODING_AGENT_DIR="$home_dir/.pi/agent" \
  TMPDIR="$tmp_dir" \
  XDG_DATA_HOME="$workdir/data" \
  XDG_STATE_HOME="$workdir/state" \
  USER=pi-memory-test \
  LOGNAME=pi-memory-test \
  node --test "${compiled_tests[@]}"

test -f "$EXTENSION_BUNDLE/memory/index.ts"
test -f "$EXTENSION_BUNDLE/shared/extension-defaults.ts"
grep -q '"memory"' "$EXTENSION_BUNDLE/package.json"
touch "$out"
