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
  innerSeconds = if deep then 7470 else 420;
  outerSeconds = if deep then 7500 else 450;
in
pkgs.runCommand (if deep then "lifecycle-recovery-deep" else "spec-lifecycle-recoverability")
  {
    nativeBuildInputs = [
      pkgs.coreutils
      pkgs.git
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
    # Per-process budgets. The outer timeout also bounds a failing checker subprocess.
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
    # Deep: six paired-engine runs, each at most 1200s, plus a 300s outer margin.
    # Regular is bounded to 420/450s; deep is not a default flake check.
    timeout --kill-after=10s ${toString outerSeconds}s node spec/lifecycle/tlc/check.mjs \
      --tier ${tier} --timeout ${toString innerSeconds} --out "$out"
  ''
