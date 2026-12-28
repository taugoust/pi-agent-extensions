{
  pkgs,
  self,
  piPackage,
  extensionBundle,
}:
let
  sdk = piPackage.override { useBun = false; };
in
pkgs.runCommand "openai-accounts-immutable-runtime-check"
  {
    nativeBuildInputs = [
      pkgs.coreutils
      pkgs.nodejs_24
    ];
  }
  ''
    source ${./openai-accounts-runtime-check.sh} ${self} ${sdk} ${extensionBundle}
  ''
