{
  pkgs,
  piPackage,
  extensionBundle,
}:
pkgs.runCommand "btw-immutable-runtime-check"
  {
    nativeBuildInputs = [
      pkgs.coreutils
      pkgs.nodejs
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
    mkdir -p "$TMPDIR/btw-test/candidate"
    cp ${../btw/claude-bridge-prompt.test.mjs} "$TMPDIR/btw-test/"
    cp ${../btw/candidate/prompt-wrapper.mjs} "$TMPDIR/btw-test/candidate/"
    node --test "$TMPDIR/btw-test/claude-bridge-prompt.test.mjs"
    timeout 150s node ${../tests/package-load.mjs} ${piPackage}/bin/pi \
      ${extensionBundle}/btw --expect btw
    printf 'BTW command registration verified offline in immutable Pi layout.\n' > "$out"
  ''
