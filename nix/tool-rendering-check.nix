{
  self,
  pkgs,
  piPackage,
}:

pkgs.buildNpmPackage {
  pname = "pi-agent-extensions-tool-rendering-check";
  version = "1.0.0";
  src = piPackage.src;
  npmDepsHash = piPackage.npmDepsHash;
  dontNpmBuild = true;
  nativeBuildInputs = [ pkgs.nodejs_24 ];
  installPhase = ''
    node ${self}/tests/tool-rendering.mjs ${self} "$PWD"
    mkdir -p "$out"
    touch "$out/passed"
  '';
}
