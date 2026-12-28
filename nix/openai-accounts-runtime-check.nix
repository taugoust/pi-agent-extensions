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
      (if pkgs.stdenv.hostPlatform.isDarwin then pkgs.flock else pkgs.util-linux)
    ];
  }
  ''
    source ${./openai-accounts-runtime-check.sh} ${self} ${sdk} ${extensionBundle}
  ''
