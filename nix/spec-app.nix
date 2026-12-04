# `nix run .#spec` runs every Quint model check and differential test on the working tree.
{ pkgs }:

pkgs.writeShellApplication {
  name = "spec";
  runtimeInputs = [
    pkgs.git
    pkgs.nodejs
    pkgs.quint
    pkgs.tmux
  ];
  text = ''
    root=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
    if [ ! -f "$root/spec/run.mjs" ]; then
      echo "Run this inside the pi-agent-extensions checkout." >&2
      exit 2
    fi
    exec node "$root/spec/run.mjs" "$@"
  '';
}
