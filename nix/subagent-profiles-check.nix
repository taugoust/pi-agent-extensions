{
  self,
  pkgs,
  piPackage,
  extensionBundle,
}:
let
  fixture = pkgs.writeText "subagent-profiles-native-fixture.ts" (
    builtins.replaceStrings [ ''from "../'' ] [ ''from "${extensionBundle}/'' ] (
      builtins.readFile "${self}/tests/subagent-profiles-native-fixture.ts"
    )
  );
  nodePi = piPackage.override { useBun = false; };
  # Test-owned immutable launchers, without host AgentSH/Paseo or real credentials.
  launcher = pkgs.writeShellScriptBin "pi-profiles-test-worker" ''
    source ${./subagent-profiles-check/launcher.sh} \
      ${pkgs.lib.getExe nodePi} ${fixture} "$@"
  '';
  driver = pkgs.writeShellScript "pi-profiles-tmux-driver" ''
    source ${./subagent-profiles-check/driver.sh} \
      ${self} ${pkgs.lib.getExe nodePi} ${extensionBundle} ${fixture} ${pkgs.lib.getExe piPackage}
  '';
in
pkgs.runCommand "pi-subagent-profiles-native-check"
  {
    nativeBuildInputs = [
      pkgs.nodejs_24
      pkgs.coreutils
      pkgs.git
      pkgs.tmux
      # The real workflows parent registry runs Taskwarrior through flock.
      pkgs.taskwarrior3
      pkgs.util-linux
    ];
  }
  ''
    source ${./subagent-profiles-check.sh} ${pkgs.lib.getExe launcher} ${extensionBundle} ${driver}
  ''
