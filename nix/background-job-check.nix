{ self, pkgs }:

let
  inherit (import ./module-test-harness.nix { inherit self pkgs; }) evaluate valid;
  moduleConfig = evaluate { extensions.background-job.enable = true; };
  moduleFiles =
    assert valid moduleConfig;
    moduleConfig.home.file;
  moduleBundle = builtins.dirOf (toString moduleFiles.".pi/agent/extensions/index.ts".source);
  modulePackages = moduleConfig.home.packages;
  maintenance = moduleConfig.systemd.user.services.pi-host-maintenance.Service;
  flockPackage = if pkgs.stdenv.hostPlatform.isDarwin then pkgs.flock else pkgs.util-linux;
  package = self.packages.${pkgs.stdenv.hostPlatform.system}.extensions;
in
pkgs.runCommand "background-job-extension-check"
  {
    SOURCE_ROOT = self;
    FIXTURES = ./background-job-check;
    EXTENSION_PACKAGE = package;
    MODULE_EXTENSION = "${moduleBundle}/background-job";
    MODULE_SHARED = "${moduleBundle}/shared";
    HAS_TMUX = toString (builtins.elem pkgs.tmux modulePackages);
    HAS_NODE = toString (builtins.elem pkgs.nodejs modulePackages);
    HAS_FLOCK = toString (builtins.elem flockPackage modulePackages);
    TEST_TMUX = "${pkgs.tmux}/bin/tmux";
    MAINTENANCE_PATH = pkgs.lib.findFirst (pkgs.lib.hasPrefix "PATH=") "" maintenance.Environment;
    MAINTENANCE_EXEC = maintenance.ExecStart;
    MAINTENANCE_TIMEOUT = maintenance.TimeoutSec;
    PI_EXE = pkgs.lib.getExe self.packages.${pkgs.stdenv.hostPlatform.system}.pi;
    HAS_MAINTENANCE_TIMER = toString (moduleConfig.systemd.user.timers ? pi-host-maintenance);
    GIT_BIN = "${pkgs.git}/bin";
    nativeBuildInputs = [
      pkgs.coreutils
      pkgs.findutils
      pkgs.git
      pkgs.jq
      pkgs.nodejs
      pkgs.tmux
      flockPackage
      pkgs.procps
      pkgs.python3
      pkgs.typescript
    ];
  }
  ''
    source ${./background-job-check.sh}
  ''
