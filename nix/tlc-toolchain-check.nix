{
  pkgs,
  tlx,
  tlc,
  apalache,
}:
pkgs.runCommand "tlc-toolchain-offline-smoke"
  {
    nativeBuildInputs = [
      pkgs.coreutils
      pkgs.quint
      pkgs.nodejs
      pkgs.jre
      tlx
      tlc
      apalache
    ];
    _JAVA_OPTIONS = "-Xmx512m";
    JVM_ARGS = "-Xmx512m";
    TLX_MAXMEM = "512";
    TLX_MAXDISK = "128";
  }
  ''
    export HOME="$TMPDIR/home"
    export TLX_CACHE="$TMPDIR/cache"
    mkdir -p "$HOME" "$out"
    quint --version > "$out/quint-version.txt"
    node --version > "$out/node-version.txt"
    apalache-mc version > "$out/apalache-version.txt" 2>&1
    # An empty HOME in the Nix sandbox proves no user cache or download is required.
    # nixpkgs' Quint wrapper supplies its pinned, immutable QUINT_HOME instead.
    cat > Generated.qnt <<'EOF'
    module Generated {
      var x: int
      action init = x' = 0
      action step = x' = 1 - x
    }
    EOF
    timeout --kill-after=5s 90s quint compile Generated.qnt --target tlaplus --verbosity 0 \
      > Generated.tla 2> "$out/quint-compile.log"
    cp Generated.tla "$out/Generated.tla"
    cat > Generated.cfg <<'EOF'
    INIT q_init
    NEXT q_step
    EOF
    timeout --kill-after=5s 30s tlx check Generated.tla -tlc -workers 1 \
      > "$out/generated-tlx.log" 2>&1
    timeout --kill-after=5s 30s tlc -workers 1 Generated.tla > "$out/generated-tlc.log" 2>&1
    cat > Smoke.tla <<'EOF'
    ----------------------------- MODULE Smoke -----------------------------
    EXTENDS Integers, Sequences, FiniteSets, TLC, Apalache, Variants, Option
    VARIABLE x
    Init == x = 0
    Next == x' = 1 - x
    Spec == Init /\ [][Next]_x /\ WF_x(Next)
    Safe == /\ x \in {0, 1}
            /\ Cardinality({0, 1}) = Len(<<0, 1>>)
            /\ VariantTag(Variant("tag", x)) = "tag"
            /\ OptionGetOrElse(Some(x), -1) = x
    Live == []<>(x = 0)
    =========================================================================
    EOF
    cat > Smoke.cfg <<'EOF'
    SPECIFICATION Spec
    INVARIANT Safe
    PROPERTY Live
    EOF
    timeout --kill-after=5s 30s tlx check Smoke.tla -tlc -workers 1 > "$out/tlx.log" 2>&1
    timeout --kill-after=5s 30s tlc -workers 1 Smoke.tla > "$out/tlc.log" 2>&1
    # Also exercise consumers that invoke Java directly with the exported classpath.
    timeout --kill-after=5s 30s java -cp ${tlc.classpath} tla2sany.SANY Smoke.tla \
      > "$out/sany.log" 2>&1
  ''
