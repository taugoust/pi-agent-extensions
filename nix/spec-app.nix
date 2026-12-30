# `nix run .#spec` runs every Quint model check and differential test on the working tree.
# It brings everything the differential tests need, including tmux and this flake's Pi.
{ pkgs, pi }:

pkgs.writeShellApplication {
  name = "spec";
  runtimeInputs = [
    pkgs.git
    pkgs.nodejs
    pkgs.quint
    pkgs.tmux
    pkgs.typescript
  ];
  text = ''
    root=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
    if [ ! -f "$root/spec/run.mjs" ]; then
      echo "Run this inside the pi-agent-extensions checkout." >&2
      exit 2
    fi
    export LIFECYCLE_DIFF_PI=''${LIFECYCLE_DIFF_PI:-${pi}/bin/pi}
    export PI_WORKFLOWS_TEST_SDK=${
      pi.override { useBun = false; }
    }/lib/node_modules/@earendil-works/pi-coding-agent
    exec node "$root/spec/run.mjs" "$@"
  '';
}
