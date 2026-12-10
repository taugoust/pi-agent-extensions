# Build test-only pi-auto packages and a closure-realised PTY runner. The provider
# is injected only by the wrapped installed Pi executable; product extensions stay
# in the normal immutable pi-auto bundle.
{
  nixpkgsSource,
  nixConfigSource,
  piAutoExtensions,
  mockProviderSource,
}:
let
  system = "x86_64-linux";
  pkgs = import (builtins.toPath nixpkgsSource) { inherit system; };
  lib = pkgs.lib;
  nixConfig = builtins.getFlake "path:${toString (builtins.toPath nixConfigSource)}";
  piPackage = nixConfig.packages.${system}.pi;
  agentshPackage = nixConfig.packages.${system}.agentsh;
  profilePackage = nixConfig.packages.${system}.pi-agent-microvm-profile;
  nixConfigPath = builtins.storePath (builtins.toPath nixConfigSource);
  sudoShimPath = "${nixConfigPath}/nix/checks/portable/microvm/pi-auto-entry-sudo-shim.sh";
  extensionBundle = builtins.storePath (builtins.toPath piAutoExtensions);
  mockProvider = pkgs.writeText "mock-provider.mjs" (
    builtins.readFile (builtins.toPath mockProviderSource)
  );
  fakePiScript =
    builtins.replaceStrings
      [ "@piExecutable@" "@mockProvider@" ]
      [ (lib.escapeShellArg (lib.getExe piPackage)) (lib.escapeShellArg (toString mockProvider)) ]
      (builtins.readFile ./fake-pi.sh);
  piWithMockProvider = pkgs.writeShellScriptBin "pi" fakePiScript;
  piAuto = pkgs.callPackage "${toString nixConfigPath}/packages/pi-auto" {
    commandTimeout = import "${toString nixConfigPath}/lib/mkCommandTimeout.nix" { };
    flock = pkgs.util-linux;
    piAutoExtensions = extensionBundle;
    piPackage = piWithMockProvider;
  };
  piAutoWorker = pkgs.callPackage "${toString nixConfigPath}/packages/pi-auto-worker" {
    inherit piAuto;
    piAutoExtensions = extensionBundle;
    flock = pkgs.util-linux;
  };
  runtimeScript =
    builtins.replaceStrings
      [
        "@PI_AUTO_GOAL_RUNTIME_SCRIPT@"
        "@PI_AUTO_GOAL_PI_BIN@"
        "@PI_AUTO_GOAL_WORKFLOWS_EXTENSION@"
        "@PI_AUTO_GOAL_SUBAGENT_EXTENSION@"
        "@PI_AUTO_GOAL_MOCK_PROVIDER@"
        "@PI_AUTO_GOAL_WORKER_BIN@"
        "@PI_AUTO_GOAL_PI_AUTO_BIN@"
        "@PI_AUTO_GOAL_AGENTSH_BIN@"
        "@PI_AUTO_GOAL_PROFILE_FILE@"
        "@PI_AUTO_GOAL_SUDO_SHIM@"
        "@PI_AUTO_GOAL_HELPER_RUNTIME@"
        "@PI_AUTO_GOAL_BASH@"
      ]
      [
        (lib.escapeShellArg (toString ./runtime.integration.mjs))
        (lib.escapeShellArg (lib.getExe piPackage))
        (lib.escapeShellArg "${extensionBundle}/workflows/index.ts")
        (lib.escapeShellArg "${extensionBundle}/subagent/index.ts")
        (lib.escapeShellArg (toString mockProvider))
        (lib.escapeShellArg (lib.getExe piAutoWorker))
        (lib.escapeShellArg (lib.getExe piAuto))
        (lib.escapeShellArg (lib.getExe agentshPackage))
        (lib.escapeShellArg "${profilePackage}/share/agentsh/runtime-profiles/pi-microvm.json")
        (lib.escapeShellArg sudoShimPath)
        (lib.escapeShellArg "192h")
        (lib.escapeShellArg (lib.getExe pkgs.bash))
      ]
      (builtins.readFile ./run-private-tmux.sh);
  integrationRunner = pkgs.writeShellApplication {
    name = "pi-auto-goal-integration";
    runtimeInputs = [
      agentshPackage
      piAuto
      piAutoWorker
      pkgs.bash
      pkgs.coreutils
      pkgs.findutils
      pkgs.gawk
      pkgs.git
      pkgs.gnugrep
      pkgs.gnused
      pkgs.jq
      pkgs.nodejs
      pkgs.systemd
      pkgs.tmux
      pkgs.util-linux
    ];
    text = runtimeScript;
  };
in
{
  inherit
    piAuto
    piAutoWorker
    piPackage
    mockProvider
    piWithMockProvider
    integrationRunner
    ;
  extensions = extensionBundle;
  agentsh = agentshPackage;
  profile = profilePackage;
}
