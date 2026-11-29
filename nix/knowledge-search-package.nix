{
  buildNpmPackage,
  lib,
  src,
  ...
}:
let
  packageMetadata = builtins.fromJSON (builtins.readFile "${src}/package.json");
in
buildNpmPackage {
  pname = "pi-knowledge-search-runtime";
  inherit (packageMetadata) version;
  inherit src;
  npmDepsHash = "sha256-Wfk+IdaPUE5GqxVU6WKaeqZVrzaH9lMytTbkPbptLbg=";
  dontNpmBuild = true;

  installPhase = ''
    runHook preInstall
    npm prune --omit=dev --offline
    mkdir -p "$out"
    cp chunker.ts config.ts embedder.ts fts-index.ts fts5-probe.ts \
      index-store.ts index.ts kb-reader.ts overview.ts package.json LICENSE "$out/"
    cp -R node_modules "$out/node_modules"
    runHook postInstall
  '';

  meta = {
    description = "Runtime source and npm closure for pi-knowledge-search";
    license = lib.licenses.mit;
    platforms = lib.platforms.unix;
  };
}
