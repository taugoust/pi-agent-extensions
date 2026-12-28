{ self, pkgs }:

let
  inherit (import ./module-test-harness.nix { inherit self pkgs; }) evaluate valid;
  moduleConfig = evaluate { extensions.background-job.enable = true; };
  moduleFiles =
    assert valid moduleConfig;
    moduleConfig.home.file;
  moduleBundle = builtins.dirOf (toString moduleFiles.".pi/agent/extensions/index.ts".source);
  modulePackages = moduleConfig.home.packages;
  flockPackage = if pkgs.stdenv.hostPlatform.isDarwin then pkgs.flock else pkgs.util-linux;
  package = self.packages.${pkgs.stdenv.hostPlatform.system}.extensions;
  typescript = pkgs.typescript_5 or pkgs.typescript;
in
pkgs.runCommand "background-job-extension-check"
  {
    SOURCE_ROOT = self;
    FIXTURES = ./background-job-check;
    IMPORT_CLOSURE = ./import-closure.mjs;
    NODE_PATH = "${typescript}/lib/node_modules";
    EXTENSION_PACKAGE = package;
    MODULE_EXTENSION = "${moduleBundle}/background-job";
    MODULE_SHARED = "${moduleBundle}/shared";
    HAS_TMUX = toString (builtins.elem pkgs.tmux modulePackages);
    HAS_NODE = toString (builtins.elem pkgs.nodejs modulePackages);
    HAS_FLOCK = toString (builtins.elem flockPackage modulePackages);
    TEST_TMUX = "${pkgs.tmux}/bin/tmux";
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
      typescript
    ];
  }
  ''
    source ${./background-job-check.sh}
  ''
