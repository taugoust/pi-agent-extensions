# One flake check per Quint reference model in spec/, and one per model's differential tests.
# A model is a directory spec/<name>/ with a check.mjs. Its differential tests are
# spec/<name>/diff/run.mjs. Run them all locally with `nix run .#spec`.
{ self, pkgs }:

let
  inherit (pkgs) lib;
  specDir = ../spec;
  sdk = self.packages.${pkgs.stdenv.hostPlatform.system}.pi.override { useBun = false; };
  models = lib.attrNames (
    lib.filterAttrs (
      name: type: type == "directory" && builtins.pathExists (specDir + "/${name}/check.mjs")
    ) (builtins.readDir specDir)
  );
  hasDiff = name: builtins.pathExists (specDir + "/${name}/diff/run.mjs");
  suite =
    name: mode:
    pkgs.runCommand "spec-${name}-${mode}"
      {
        nativeBuildInputs = [
          pkgs.git
          pkgs.nodejs
          pkgs.quint
          pkgs.python3
          pkgs.tmux
          pkgs.typescript
          pkgs.util-linux
        ];
        LIFECYCLE_DIFF_PI = lib.getExe self.packages.${pkgs.stdenv.hostPlatform.system}.pi;
        PI_WORKFLOWS_TEST_SDK = "${sdk}/lib/node_modules/@earendil-works/pi-coding-agent";
      }
      ''
        source ${./spec-check.sh} ${self} ${name} ${mode}
      '';
in
{
  spec-lifecycle-reap-sensitivity = suite "lifecycle" "reap-sensitivity";
}
// lib.listToAttrs (
  lib.concatMap (
    name:
    [
      {
        name = "spec-${name}";
        value = suite name "model";
      }
    ]
    ++ lib.optional (hasDiff name) {
      name = "spec-${name}-diff";
      value = suite name "diff";
    }
  ) models
)
