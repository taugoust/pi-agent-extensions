# Quint's generated TLA+ imports these modules in addition to TLC's standard library.
# Keep the upstream module layout so Java's module resolver works offline too.
{
  lib,
  runCommand,
  fetchurl,
}:
let
  rev = "78b8e72c982bca06507d7c1d9fc404cffc7cbb8e";
  modules =
    lib.mapAttrs
      (
        name: hash:
        fetchurl {
          url = "https://raw.githubusercontent.com/apalache-mc/apalache/${rev}/src/tla/${name}.tla";
          inherit hash;
        }
      )
      {
        Apalache = "sha256-qRFbQE5yxY/QhfgbxZzJGPitrEn+q/tX+OKFvHq1z6w=";
        Variants = "sha256-0puMaxFwPGmguTCy7wmqPxaoLvent0qsJ2zdmAHyObA=";
        Option = "sha256-CsgEnXa1fY+E/Ly0+MXhQ5jFeZWaxO9SuxRNpdbqXoc=";
      };
in
runCommand "apalache-tla-modules-${builtins.substring 0 7 rev}"
  {
    meta = {
      description = "Apalache TLA+ modules used by Quint-generated specifications";
      homepage = "https://github.com/apalache-mc/apalache";
      license = lib.licenses.asl20;
      platforms = lib.platforms.all;
    };
  }
  ''
    mkdir -p "$out/tla2sany/StandardModules"
    ${lib.concatStringsSep "\n" (
      lib.mapAttrsToList (name: src: ''
        cp ${src} "$out/tla2sany/StandardModules/${name}.tla"
      '') modules
    )}
  ''
