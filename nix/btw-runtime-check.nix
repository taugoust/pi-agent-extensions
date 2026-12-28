{
  pkgs,
  piPackage,
  extensionBundle,
}:
let
  sdk = piPackage.override { useBun = false; };
in
pkgs.runCommand "btw-immutable-runtime-check"
  {
    nativeBuildInputs = [
      pkgs.coreutils
      pkgs.nodejs_24
    ];
  }
  ''
    set -euo pipefail
    test -f ${extensionBundle}/btw/index.ts
    test -f ${extensionBundle}/btw/LICENSE
    export HOME="$TMPDIR/home"
    export PI_CODING_AGENT_DIR="$HOME/agent"
    export PI_OFFLINE=1
    export NODE_PATH=
    mkdir -p "$PI_CODING_AGENT_DIR"
    cp -r ${../btw} btw-test
    node --test btw-test/claude-bridge-prompt.test.mjs
    timeout 150s node ${../tests/package-load.mjs} ${sdk}/bin/pi \
      ${extensionBundle}/index.ts --expect btw
    printf 'BTW command registration verified offline in immutable Pi layout.\n' > "$out"
  ''
