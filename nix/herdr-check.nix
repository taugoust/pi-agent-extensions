{ self, pkgs }:

let
  packages = self.packages.${pkgs.stdenv.hostPlatform.system};
  fixture = pkgs.writeShellScript "herdr-fixture" (builtins.readFile ./herdr-check.sh);
  pi = packages.pi.override { useBun = false; };
  compiled = [
    "background-job/herdr-viewer.test.mjs"
    "subagent/hc-worker.test.mjs"
  ];
  tests = [
    "terminal/hc.test.mjs"
    "terminal/herdr.test.mjs"
  ]
  ++ compiled;
  path = pkgs.lib.makeBinPath [
    pkgs.bash
    pkgs.coreutils
    pkgs.gnugrep
    pkgs.jq
    pkgs.nodejs
    pkgs.tmux
    pkgs.util-linux
    packages.herdr-core
    packages.herdr
  ];
in
pkgs.runCommand "herdr-check"
  {
    nativeBuildInputs = [
      pkgs.nodejs
      pkgs.python3
      pkgs.typescript
    ];
  }
  ''
    printf '%s\n' '{"type":"module"}' >package.json
    cp -r ${self}/terminal .
    chmod -R u+w terminal
    tsc -p terminal
    NODE_PATH=${pkgs.typescript}/lib/node_modules \
      node ${./import-closure.mjs} ${self} ${pkgs.lib.escapeShellArgs compiled} >closure
    build=$PWD
    (cd ${self} && xargs -0 cp --parents --no-preserve=mode -t "$build") <closure
    grep -z '\.ts$' closure | xargs -0 tsc --rewriteRelativeImportExtensions --noCheck \
      --skipLibCheck --module nodenext --moduleResolution nodenext --target es2022
    mkdir -p node_modules/@earendil-works node_modules/@sinclair/typebox systemd-bin
    ln -s ${pi}/lib/node_modules/@earendil-works/pi-coding-agent node_modules/@earendil-works/
    printf '%s\n' '{"type":"module","main":"index.js"}' \
      >node_modules/@sinclair/typebox/package.json
    cp ${./background-job-check/typebox.mjs} node_modules/@sinclair/typebox/index.js
    install -m 755 ${./fake-systemd.py} systemd-bin/systemd-run
    patchShebangs systemd-bin
    ln -s systemd-run systemd-bin/systemctl
    mkdir -m 700 home tmp runtime hc-runtime config state data systemd-state
    timeout 60 env -i PATH="$PWD/systemd-bin:${path}" HOME="$PWD/home" TMPDIR="$PWD/tmp" \
      XDG_RUNTIME_DIR="$PWD/runtime" XDG_CONFIG_HOME="$PWD/config" \
      XDG_STATE_HOME="$PWD/state" XDG_DATA_HOME="$PWD/data" \
      SHELL=${pkgs.bash}/bin/bash TERM=xterm-256color TEST_SYSTEMD_STATE="$PWD/systemd-state" \
      PI_TUI_TEST_PI=${pi}/bin/pi \
      HC_SESSION=check HC_SOCKET="$PWD/hc-runtime/herdr-core/check.sock" \
      HERDR_SOCKET_PATH="$PWD/config/herdr/sessions/check/herdr.sock" \
      ${fixture} ${pkgs.lib.escapeShellArgs tests}
    touch "$out"
  ''
