#!/usr/bin/env bash
# Build one e2e check against the extensions of another revision. The scenarios, driver and
# scripted provider stay those of this checkout.
#
#   nix/e2e/against.sh <revision> [check] [extra nix build args...]
#   nix/e2e/against.sh 56432c5c e2e-bugs
set -euo pipefail
rev=$(git rev-parse "${1:?revision}")
check=${2:-e2e-bugs}
shift $(($# < 2 ? $# : 2))
root=$(git rev-parse --show-toplevel)
system=$(nix eval --impure --raw --expr builtins.currentSystem)
exec nix build -L --no-link --impure "$@" --expr "
  let
    flake = builtins.getFlake \"git+file://$root\";
    src = builtins.fetchGit { url = \"$root\"; rev = \"$rev\"; };
  in (flake.legacyPackages.$system.e2eAgainst src).$check"
