# Reuse nixpkgs Quint's exact Apalache compiler and preseeded QUINT_HOME.
# Quint already pins the distribution hash and patches the launcher's shebang.
{
  lib,
  runCommand,
  makeWrapper,
  quint,
  jre,
  coreutils,
}:
let
  version = quint.apalacheVersion;
  distribution = "${quint}/share/quint/apalache-dist-${version}/apalache";
in
runCommand "apalache-${version}"
  {
    nativeBuildInputs = [ makeWrapper ];
    passthru = {
      inherit version;
      inherit (quint) apalacheDist;
    };
    meta = {
      description = "Apalache compiler used by the pinned Quint TLA+ backend";
      homepage = "https://github.com/apalache-mc/apalache";
      license = lib.licenses.asl20;
      platforms = lib.platforms.unix;
      mainProgram = "apalache-mc";
    };
  }
  ''
    mkdir -p "$out/bin"
    makeWrapper ${distribution}/bin/apalache-mc "$out/bin/apalache-mc" \
      --prefix PATH : ${
        lib.makeBinPath [
          jre
          coreutils
        ]
      }
  ''
