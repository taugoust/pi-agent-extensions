{
  lib,
  esbuild,
  stdenvNoCC,
  src,
  ...
}:
let
  packageMetadata = builtins.fromJSON (builtins.readFile "${src}/package.json");
in
stdenvNoCC.mkDerivation {
  pname = "pi-session-search-runtime";
  inherit (packageMetadata) version;
  inherit src;
  nativeBuildInputs = [ esbuild ];
  dontConfigure = true;
  dontBuild = true;
  installPhase = ''
    runHook preInstall
    mkdir -p "$out"
    ${esbuild}/bin/esbuild "$src/index-worker.ts" \
      --bundle --platform=node --format=esm --target=node22 \
      --outfile="$out/index-worker.js"
    cp config.ts embedder.ts fts-index.ts fts5-probe.ts index-service.ts index.ts \
      index-worker.ts parser.ts reader.ts runtime-policy.ts utils.ts package.json LICENSE "$out/"
    runHook postInstall
  '';
  meta = {
    description = "Pi session search extension runtime";
    license = lib.licenses.mit;
    platforms = lib.platforms.unix;
  };
}
