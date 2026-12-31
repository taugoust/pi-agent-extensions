{
  lib,
  buildNpmPackage,
  src,
  python3,
  nodejs,
  stdenv,
  autoPatchelfHook,
}:
buildNpmPackage {
  pname = "pi-claude-bridge";
  version = (builtins.fromJSON (builtins.readFile (src + "/package.json"))).version;
  inherit src;
  patches = [ ./tool-search-names.patch ];

  postPatch = "${python3}/bin/python3 ${./prune-dev-dependencies.py}";
  npmDepsHash = "sha256-ufTsOFxAKE5xUfF9yfLNELwshUGkx+4E3HibjcE+PVY=";
  npmFlags = [
    "--ignore-scripts"
    "--legacy-peer-deps"
  ];
  npmInstallFlags = [ "--omit=dev" ];
  dontNpmBuild = true;

  nativeBuildInputs = lib.optionals stdenv.hostPlatform.isLinux [ autoPatchelfHook ];
  buildInputs = lib.optionals stdenv.hostPlatform.isLinux [ stdenv.cc.cc.lib ];

  installPhase = builtins.readFile ./install.sh;

  doInstallCheck = true;
  nativeInstallCheckInputs = [ nodejs ];
  installCheckPhase = ''
    ${builtins.readFile ./install-check.sh}
    BRIDGE_TEST_ROOT="$out" timeout 30s node --test ${./tool-search-names.test.mjs}
    ${lib.optionalString stdenv.hostPlatform.isLinux ''
      sdk=node_modules/@anthropic-ai/claude-agent-sdk-linux-${stdenv.hostPlatform.node.arch}
      "$sdk/claude" --version
    ''}
  '';

  meta = {
    description = "Claude Agent SDK provider for Pi";
    homepage = "https://github.com/elidickinson/pi-claude-bridge";
    license = lib.licenses.mit;
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
}
