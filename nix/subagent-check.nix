{
  self,
  pkgs,
  piPackage ? null,
  tuiWorkerLauncher ? null,
  tier ? "release",
}:

let
  sdk = self.packages.${pkgs.stdenv.hostPlatform.system}.pi.override { useBun = false; };
  sdkRoot = "${sdk}/lib/node_modules/@earendil-works/pi-coding-agent";
  mkExtensionBundle = import ./mk-extension-bundle.nix {
    inherit self;
    lib = pkgs.lib;
  };
  sandboxOnlyBundle = mkExtensionBundle {
    inherit pkgs;
    name = "sandbox-only-subagent-check-bundle";
    extensions = [ "sandbox" ];
  };
  subagentOnlyBundle = mkExtensionBundle {
    inherit pkgs;
    name = "subagent-only-finalizer-check-bundle";
    extensions = [ "subagent" ];
  };
  piAutoBundle = mkExtensionBundle {
    inherit pkgs;
    name = "pi-auto-subagent-check-bundle";
    extensions = [
      "sandbox"
      "auto"
    ];
  };
in
assert builtins.elem tier [
  "fast"
  "release"
];
pkgs.runCommand (if tier == "fast" then "subagent-fast-check" else "subagent-check")
  (
    {
      nativeBuildInputs = [
        pkgs.gnugrep
        pkgs.git
        pkgs.jq
        pkgs.nodejs
        pkgs.python3
        pkgs.typescript
        pkgs.tmux
        pkgs.taskwarrior3
        pkgs.util-linux
      ];
      NODE_PATH = "${pkgs.typescript}/lib/node_modules";
      srcRoot = self;
      fixtureRoot = ./subagent-check;
      typeboxPackage = "${sdkRoot}/node_modules/typebox";
      piAiPackage = "${sdkRoot}/node_modules/@earendil-works/pi-ai";
      inherit
        sandboxOnlyBundle
        subagentOnlyBundle
        piAutoBundle
        sdkRoot
        tier
        ;
      mkfifoBin = "${pkgs.coreutils}/bin/mkfifo";
      piBin = pkgs.lib.optionalString (piPackage != null) (pkgs.lib.getExe piPackage);
      tuiRootLauncher = pkgs.lib.optionalString (piPackage != null) (
        pkgs.lib.getExe (if tuiWorkerLauncher != null then tuiWorkerLauncher else piPackage)
      );
      tuiRootMode = if tuiWorkerLauncher != null then "guard-only" else "none";
    }
    // pkgs.lib.optionalAttrs pkgs.stdenv.isLinux {
      LOCALE_ARCHIVE = "${pkgs.glibcLocales}/lib/locale/locale-archive";
    }
  )
  ''
    source ${./subagent-check.sh}
  ''
