{ self, pkgs }:
let
  typescript = pkgs.typescript_5 or pkgs.typescript;
in
pkgs.runCommand "pi-undefined-names"
  {
    nativeBuildInputs = [ pkgs.nodejs_24 ];
  }
  ''
    export NODE_PATH=${typescript}/lib/node_modules
    node --test ${self}/nix/terminal-boundary.test.mjs
    node ${self}/nix/terminal-boundary.mjs ${self}
    ln -s ${self.packages.${pkgs.stdenv.hostPlatform.system}.default} "$out"
  ''
