{
  self,
  pkgs,
  pi-openai-fast-mode,
}:
let
  bundle = self.lib.mkExtensionBundle {
    inherit pkgs;
    name = "openai-fast-mode-deduplicated-bundle";
    packageName = "openai-fast-mode-deduplicated-bundle";
    extensions = [
      "openai-fast-mode"
      "openai-fast-mode"
    ];
  };
  defaultBundle = self.packages.${pkgs.stdenv.hostPlatform.system}.extensions;
  pi = self.packages.${pkgs.stdenv.hostPlatform.system}.pi;
  inherit
    (import ./module-test-harness.nix {
      inherit self pkgs;
      module = self.homeManagerModules.default;
    })
    evaluate
    ;
  hmBase = evaluate { };
  hmEnabled = evaluate { extensions.openai-fast-mode.enable = true; };
  hmFiles = hmEnabled.home.file;
in
pkgs.runCommand "openai-fast-mode-check"
  {
    nativeBuildInputs = [
      pkgs.jq
      pkgs.nodejs
      pkgs.python3
    ];
    inherit bundle defaultBundle pi;
    fastModePackage = pi-openai-fast-mode;
    hmEnabledByDefault = if hmBase.programs.pi.extensions.openai-fast-mode.enable then "1" else "0";
    # The files fast mode adds on top of the default module. Other default extensions
    # (issue, questionnaire, ...) come and go without touching this check.
    hmAddedFiles = toString (
      builtins.filter (name: !(hmBase.home.file ? ${name})) (builtins.attrNames hmFiles)
    );
    hmFilesManifest = pkgs.writeText "hm-files.json" (
      builtins.toJSON (
        map (name: {
          inherit name;
          source = hmFiles.${name}.source or (pkgs.writeText "hm-file" hmFiles.${name}.text);
          recursive = hmFiles.${name}.recursive or false;
        }) (builtins.attrNames hmFiles)
      )
    );
    rpcTest = ./openai-fast-mode-check/rpc.py;
    rpcFixtureTest = ./openai-fast-mode-check/test_rpc.py;
  }
  ''
    RPC_FIXTURE="$rpcTest" python3 "$rpcFixtureTest"
    source ${./openai-fast-mode-check.sh}
  ''
