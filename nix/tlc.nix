# nixpkgs' tlc wrapper fixes -cp to just the tools jar, ignoring CLASSPATH.
# Include Quint's extra modules in the Java classpath explicitly.
{
  runCommand,
  makeWrapper,
  jre,
  tlaplus18,
  apalache-tla-modules,
}:
let
  jar = "${tlaplus18}/share/java/tla2tools.jar";
  classpath = "${jar}:${apalache-tla-modules}";
in
runCommand "tlc-quint-${tlaplus18.version}"
  {
    nativeBuildInputs = [ makeWrapper ];
    passthru = {
      inherit jar classpath;
    };
    meta = {
      inherit (tlaplus18.meta) license homepage platforms;
      description = "TLC with offline module dependencies for Quint-generated TLA+";
      mainProgram = "tlc";
    };
  }
  ''
    mkdir -p "$out/bin" "$out/share/java"
    ln -s ${jar} "$out/share/java/tla2tools.jar"
    makeWrapper ${jre}/bin/java "$out/bin/tlc" \
      --add-flags "-XX:+UseParallelGC -cp ${classpath} tlc2.TLC"
    makeWrapper ${jre}/bin/java "$out/bin/tlasany" \
      --add-flags "-XX:+UseParallelGC -cp ${classpath} tla2sany.SANY"
  ''
