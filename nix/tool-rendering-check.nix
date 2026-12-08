{
  self,
  pkgs,
  piPackage,
}:

pkgs.buildNpmPackage {
  pname = "pi-agent-extensions-tool-rendering-check";
  version = "1.0.0";
  src = piPackage.src;
  npmDepsHash = "sha256-npDQwvrXeoxvoK/ItLeB4q5UGEbslZ9onOlgclM8IcI=";
  dontNpmBuild = true;
  nativeBuildInputs = [ pkgs.nodejs_24 ];
  installPhase = ''
    node ${self}/tests/tool-rendering.mjs ${self} "$PWD"
    mkdir -p "$out"
    touch "$out/passed"
  '';
}
