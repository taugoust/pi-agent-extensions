{
  self,
  pkgs,
  tlx,
  tlc,
  apalache,
  apalache-tla-modules,
  tier ? "regular",
}:
assert builtins.elem tier [
  "regular"
  "deep"
];
let
  sdk = self.packages.${pkgs.stdenv.hostPlatform.system}.pi.override { useBun = false; };
  deep = tier == "deep";
  # CPU-second budget of the checker process itself, which parses and compares every graph.
  # Regular measured about 75 CPU seconds.
  checkerCpuSeconds = if deep then 7200 else 300;
in
pkgs.runCommand (if deep then "lifecycle-recovery-deep" else "spec-lifecycle-recoverability")
  {
    nativeBuildInputs = [
      pkgs.coreutils
      pkgs.git
      pkgs.ps
      pkgs.tmux
      (if pkgs.stdenv.hostPlatform.isDarwin then pkgs.flock else pkgs.util-linux)
      pkgs.nodejs
      pkgs.python3
      pkgs.taskwarrior3
      pkgs.util-linux
      pkgs.quint
      pkgs.jre
      tlx
      tlc
      apalache
    ];
    PI_WORKFLOWS_TEST_SDK = "${sdk}/lib/node_modules/@earendil-works/pi-coding-agent";
    # nixpkgs' Quint wrapper fixes QUINT_HOME to its offline compiler/evaluator cache.
    TLA2TOOLS_JAR = tlc.jar;
    CLASSPATH = tlc.classpath;
    TLX_PATH = "${apalache-tla-modules}/tla2sany/StandardModules";
    # Per-process memory budgets.
    TLX_MAXMEM = "1024";
    TLX_MAXDISK = "1024";
    # Fall back to dynamic values on a layout miss instead of repeatedly rebuilding the JIT.
    TLX_MAX_RESTARTS = "0";
    # Compiler and Java TLC heap budgets; no unbounded default JVM heap.
    JAVA_TOOL_OPTIONS = "-Xmx1024m";
    JVM_ARGS = "-Xmx1024m";
    NODE_OPTIONS = "--max-old-space-size=1024";
  }
  ''
    export HOME="$TMPDIR/home"
    export TLX_CACHE="$TMPDIR/tlx-cache"
    mkdir -p "$HOME" "$TMPDIR/systemd-bin" "$TMPDIR/systemd-state"
    cp ${./fake-systemd.py} "$TMPDIR/systemd-bin/systemd-run"
    chmod +x "$TMPDIR/systemd-bin/systemd-run"
    patchShebangs "$TMPDIR/systemd-bin/systemd-run"
    ln -s systemd-run "$TMPDIR/systemd-bin/systemctl"
    export TEST_SYSTEMD_STATE="$TMPDIR/systemd-state"
    export PATH="$TMPDIR/systemd-bin:$PATH"
    cp -r ${self} "$TMPDIR/src"
    chmod -R u+w "$TMPDIR/src"
    cd "$TMPDIR/src"
    # No wall-clock limit, so builder load cannot decide the result. Every step has a CPU
    # budget and a hang watchdog. The soft limit lets each step set its own hard budget.
    ulimit -S -t ${toString checkerCpuSeconds}
    node spec/lifecycle/tlc/check.mjs --tier ${tier} --out "$out"
  ''
