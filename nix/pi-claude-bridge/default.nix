{
  lib,
  buildNpmPackage,
  src,
  python3,
  nodejs,
}:
buildNpmPackage {
  pname = "pi-claude-bridge";
  version = (builtins.fromJSON (builtins.readFile (src + "/package.json"))).version;
  inherit src;

  # Pi supplies its own modules. Only retain the locked runtime graph; some
  # upstream development-only lock entries also lack integrity hashes.
  postPatch = "${python3}/bin/python3 ${./prune-dev-dependencies.py}";
  npmDepsHash = "sha256-MQwWUcztDVSOkoPv5pBM/Oyjjky9uDFVqtYpx/A9L7w=";
  npmFlags = [
    "--ignore-scripts"
    "--legacy-peer-deps"
  ];
  npmInstallFlags = [ "--omit=dev" ];
  dontNpmBuild = true;

  installPhase = builtins.readFile ./install.sh;

  doInstallCheck = true;
  nativeInstallCheckInputs = [ nodejs ];
  installCheckPhase = builtins.readFile ./install-check.sh;

  meta = {
    description = "Claude Agent SDK provider for Pi";
    homepage = "https://github.com/elidickinson/pi-claude-bridge";
    license = lib.licenses.mit;
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
}
