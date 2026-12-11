{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  makeWrapper,
  apalache-tla-modules,
}:
let
  releases = {
    aarch64-darwin = {
      target = "aarch64-apple-darwin";
      hash = "sha256-Y9ySl6R7sA5pGCfcH86hPf6BdneEidTYuhEUHfdDAzc=";
    };
    aarch64-linux = {
      target = "aarch64-unknown-linux-gnu";
      hash = "sha256-TE30ARhl9LXlg5YWcE1hC7srscf8JjTR1wEvK/Wj3i0=";
    };
    x86_64-linux = {
      target = "x86_64-unknown-linux-gnu";
      hash = "sha256-qbm+1fqC3Yjhl8Mn1qxc9a7/QerOHb3mRsRbMrSp584=";
    };
  };
  release = releases.${stdenv.hostPlatform.system};
in
stdenv.mkDerivation (finalAttrs: {
  pname = "tlx";
  version = "0.2.1";

  # Hashes from the release's SHA256SUMS. No downloads occur when checking a model.
  src = fetchurl {
    url =
      "https://github.com/tlaplus-x/tlx/releases/download/v${finalAttrs.version}/"
      + "tlx-${release.target}-v${finalAttrs.version}.tar.gz";
    inherit (release) hash;
  };

  nativeBuildInputs = [ makeWrapper ] ++ lib.optional stdenv.hostPlatform.isLinux autoPatchelfHook;
  buildInputs = lib.optional stdenv.hostPlatform.isLinux stdenv.cc.cc.lib;
  dontBuild = true;
  # The release is already compiled and signed on macOS.
  dontStrip = true;

  installPhase = ''
    runHook preInstall
    install -Dm755 tlx "$out/bin/tlx"
    install -Dm644 LICENSE "$out/share/licenses/tlx/LICENSE"
    wrapProgram "$out/bin/tlx" \
      --suffix TLX_PATH : ${apalache-tla-modules}/tla2sany/StandardModules \
      --set-default CC ${stdenv.cc}/bin/cc
    runHook postInstall
  '';

  meta = {
    description = "Native-code TLA+ model checker with TLC-compatible checking";
    homepage = "https://github.com/tlaplus-x/tlx";
    license = lib.licenses.mit;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = builtins.attrNames releases;
    mainProgram = "tlx";
  };
})
