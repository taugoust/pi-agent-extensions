# An idle Pi with every Linux extension loaded must not re-send unchanged footer
# statuses or widgets. Each one re-renders the footer, which walks the session (#708).
{
  pkgs,
  piPackage,
  extensionBundle,
}:
pkgs.runCommand "status-churn-check"
  {
    nativeBuildInputs = [
      pkgs.coreutils
      pkgs.nodejs
      pkgs.git
      pkgs.taskwarrior3
      pkgs.util-linux
    ];
  }
  ''
    set -euo pipefail
    export HOME="$TMPDIR/home"
    extensions=()
    for dir in ${extensionBundle}/*/; do
      name=$(basename "$dir")
      [ "$name" = mac-system-theme ] && continue
      [ -f "$dir/index.ts" ] && extensions+=("''${dir%/}")
    done
    STATUS_CHURN_SCRIPT=${../tests/status-churn.mjs} \
      timeout 30s node --test ${../tests/status-churn.test.mjs}
    timeout 120s node ${../tests/status-churn.mjs} ${piPackage}/bin/pi 12 "''${extensions[@]}"
    touch "$out"
  ''
