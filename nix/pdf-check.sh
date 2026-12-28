# Inputs: SOURCE_ROOT (source tree), FIXTURES (JavaScript fixtures).
set -euo pipefail

workdir="$TMPDIR/pdf-check"
srcdir="$workdir/src"
outdir="$workdir/out"
mkdir -p "$outdir/node_modules/@sinclair/typebox"

node "$IMPORT_CLOSURE" "$SOURCE_ROOT" pdf/index.test.ts >"$workdir/closure.files"
while IFS= read -r -d '' file; do
  mkdir -p "$srcdir/$(dirname "$file")"
  cp "$SOURCE_ROOT/$file" "$srcdir/$file"
  case "$file" in
  *.ts | *.mts | *.cts) ;;
  *)
    mkdir -p "$outdir/$(dirname "$file")"
    cp "$srcdir/$file" "$outdir/$file"
    chmod u+w "$outdir/$file"
    ;;
  esac
done <"$workdir/closure.files"
printf '{"type":"module"}\n' >"$srcdir/package.json"
printf '{"type":"module"}\n' >"$outdir/package.json"

cat >"$outdir/node_modules/@sinclair/typebox/package.json" <<'EOF'
{
  "name": "@sinclair/typebox",
  "type": "module",
  "main": "./index.js"
}
EOF
cp "$FIXTURES/typebox.mjs" "$outdir/node_modules/@sinclair/typebox/index.js"

tsc \
  --noCheck \
  --skipLibCheck \
  --module nodenext \
  --moduleResolution nodenext \
  --rewriteRelativeImportExtensions \
  --target es2022 \
  --rootDir "$srcdir" \
  --outDir "$outdir" \
  "$srcdir/pdf/index.test.ts"

node "$outdir/pdf/index.test.js"
mkdir -p "$out"
touch "$out/passed"
