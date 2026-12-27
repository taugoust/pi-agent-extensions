{ self, pkgs }:
# The behaviour checks compile with --noCheck, so a name that a cut deleted but a cleanly merged
# caller still uses only fails at runtime. This fails on any undefined name in production code.
pkgs.runCommand "undefined-names-check"
  {
    src = self;
    nativeBuildInputs = [
      pkgs.git
      pkgs.gnugrep
      pkgs.typescript
    ];
  }
  ''
    cd "$src"
    echo 'declare const Buffer: any;
    declare function setImmediate(callback: (...args: any[]) => void, ...args: any[]): any;' \
      > "$TMPDIR/globals.d.ts"
    files=$(find . -name node_modules -prune -o \( -name '*.ts' -o -name '*.mts' \) -print |
      grep -Ev '\.test\.m?ts$|^\./(nix|spec)/|test-extension|fixture' | sort)
    tsc --noEmit --skipLibCheck --allowImportingTsExtensions --module nodenext \
      --moduleResolution nodenext --target es2022 --lib es2023,dom \
      "$TMPDIR/globals.d.ts" $files > "$TMPDIR/tsc.log" 2>&1 || true
    if grep -E 'error TS(2304|2552)' "$TMPDIR/tsc.log"; then
      echo "Undefined names in production code" >&2
      exit 1
    fi
    touch "$out"
  ''
