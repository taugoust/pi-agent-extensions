{
  self,
  pkgs,
  piPackage,
  extensionBundle,
}:
let
  sdk = piPackage.override { useBun = false; };
  fixture = pkgs.writeText "subagent-profiles-native-fixture.ts" (
    builtins.replaceStrings [ ''from "../'' ] [ ''from "${extensionBundle}/'' ] (
      builtins.readFile "${self}/tests/subagent-profiles-native-fixture.ts"
    )
  );
  # Test-owned immutable launchers, without host AgentSH/Paseo or real credentials.
  launcher = pkgs.writeShellScriptBin "pi-profiles-test-worker" ''
    source ${./subagent-profiles-check/launcher.sh} \
      ${pkgs.lib.getExe sdk} ${fixture} "$@"
  '';
  driver = pkgs.writeShellScript "pi-profiles-tmux-driver" ''
    source ${./subagent-profiles-check/driver.sh} \
      ${self} ${pkgs.lib.getExe sdk} ${extensionBundle} ${fixture}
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
