{
  self,
  pkgs,
  tlx,
  tlc,
  apalache,
  apalache-tla-modules,
}:
pkgs.runCommand "spec-lifecycle-recoverability"
  {
    nativeBuildInputs = [
      pkgs.coreutils
      pkgs.git
      pkgs.tmux
      pkgs.nodejs
      pkgs.quint
      pkgs.jre
      tlx
      tlc
      apalache
    ];
    # nixpkgs' Quint wrapper fixes QUINT_HOME to its offline compiler/evaluator cache.
    TLA2TOOLS_JAR = tlc.jar;
    CLASSPATH = tlc.classpath;
    TLX_PATH = "${apalache-tla-modules}/tla2sany/StandardModules";
    # Per-process budgets. The outer timeout also bounds a failing checker subprocess.
    TLX_MAXMEM = "1024";
    TLX_MAXDISK = "1024";
    # Unlike _JAVA_OPTIONS, explicit checker -Xmx512m may lower this default.
    JAVA_TOOL_OPTIONS = "-Xmx1024m";
    JVM_ARGS = "-Xmx1024m";
  }
  ''
    export HOME="$TMPDIR/home"
    export TLX_CACHE="$TMPDIR/tlx-cache"
    mkdir -p "$HOME"
    cp -r ${self} "$TMPDIR/src"
    chmod -R u+w "$TMPDIR/src"
    cd "$TMPDIR/src"
    # Leave the runner's 360s deadline time to kill its detached checker process group.
    timeout --kill-after=10s 390s node spec/lifecycle/tlc/check.mjs --timeout 360 --out "$out"
  ''
