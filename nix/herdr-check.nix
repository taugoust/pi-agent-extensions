{ self, pkgs }:

let
  packages = self.packages.${pkgs.stdenv.hostPlatform.system};
  fixture = pkgs.writeShellScript "herdr-fixture" (builtins.readFile ./herdr-check.sh);
  tests = [
    "terminal/hc.test.mjs"
    "terminal/herdr.test.mjs"
  ];
  path = pkgs.lib.makeBinPath [
    pkgs.coreutils
    pkgs.jq
    pkgs.nodejs
    packages.herdr-core
    packages.herdr
  ];
in
pkgs.runCommand "herdr-check" { nativeBuildInputs = [ pkgs.typescript ]; } ''
  cp -r ${self}/terminal .
  chmod -R u+w terminal
  tsc -p terminal
  mkdir -m 700 home runtime config state data
  timeout 60 env -i PATH=${path} HOME="$PWD/home" \
    XDG_RUNTIME_DIR="$PWD/runtime" XDG_CONFIG_HOME="$PWD/config" \
    XDG_STATE_HOME="$PWD/state" XDG_DATA_HOME="$PWD/data" \
    SHELL=${pkgs.bash}/bin/bash TERM=xterm-256color \
    HC_SESSION=check HC_SOCKET="$PWD/runtime/herdr-core/check.sock" \
    HERDR_SOCKET_PATH="$PWD/config/herdr/sessions/check/herdr.sock" \
    ${fixture} ${pkgs.lib.escapeShellArgs tests}
  touch "$out"
''
