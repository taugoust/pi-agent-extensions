{
  self,
  piPackage,
}:
# Idle admission and automatic compaction against the real installed Pi SDK.
piPackage.overrideAttrs (old: {
  pname = "pi-idle-context-runtime-check";
  preBuild = (old.preBuild or "") + ''
    bash ${./idle-context-runtime-check.sh} ${self}
  '';
  preInstall = "";
  installPhase = ''
    mkdir -p "$out"
    echo 'Idle admission runtime suites passed against the real Pi SDK.' > "$out/passed"
  '';
  postInstall = "";
})
