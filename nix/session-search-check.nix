{ pkgs, self }:
let
  runtime = pkgs.callPackage ./session-search-package.nix { src = "${self}/session-search"; };
  bundle = self.lib.mkExtensionBundle {
    inherit pkgs;
    extensions = [ "session-search" ];
  };
in
pkgs.runCommand "pi-session-search-behavior-check"
  {
    nativeBuildInputs = [
      pkgs.nodejs
      pkgs.coreutils
      pkgs.jq
    ];
  }
  ''
    mkdir -p "$TMPDIR/home" "$TMPDIR/agent" "$TMPDIR/data" "$TMPDIR/state"
    test -f ${runtime}/index.ts
    test -f ${runtime}/index-worker.js
    test -f ${runtime}/LICENSE
    test -f ${bundle}/session-search/index-worker.js
    test -f ${bundle}/shared/extension-defaults.ts
    test "$(jq '[.pi.extensions[] | select(. == "session-search")] | length' \
      ${bundle}/package.json)" -eq 1
    cp -R ${runtime} "$TMPDIR/runtime"
    chmod -R u+w "$TMPDIR/runtime"
    cp ${self}/session-search/index.test.ts "$TMPDIR/runtime/index.test.ts"
    mkdir -p "$TMPDIR/runtime/node_modules/typebox"
    printf '%s' '{"name":"typebox","type":"module","exports":"./index.js"}' \
      > "$TMPDIR/runtime/node_modules/typebox/package.json"
    printf '%s' 'export const Type = new Proxy({}, { get: () => () => ({}) });' \
      > "$TMPDIR/runtime/node_modules/typebox/index.js"
    env -i \
      HOME="$TMPDIR/home" \
      USER=theo \
      LOGNAME=theo \
      PI_CODING_AGENT_DIR="$TMPDIR/agent" \
      XDG_DATA_HOME="$TMPDIR/data" \
      XDG_STATE_HOME="$TMPDIR/state" \
      PI_SESSION_SEARCH_WORKER_FILE="${runtime}/index-worker.js" \
      TMPDIR="$TMPDIR" \
      PATH="${pkgs.nodejs}/bin:${pkgs.coreutils}/bin" \
      ${pkgs.nodejs}/bin/node --experimental-strip-types --test \
      ${self}/session-search/config.test.ts \
      ${self}/session-search/parser.test.ts \
      ${self}/session-search/runtime-policy.test.ts \
      ${self}/session-search/reader.test.ts \
      ${self}/session-search/worker.test.mjs \
      "$TMPDIR/runtime/index.test.ts"
    touch "$out"
  ''
