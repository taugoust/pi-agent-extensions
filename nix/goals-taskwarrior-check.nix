{ pkgs, self }:
let
  sdk = self.packages.${pkgs.stdenv.hostPlatform.system}.pi.override { useBun = false; };
  sdkRoot = "${sdk}/lib/node_modules/@earendil-works/pi-coding-agent";
  harness = import ./module-test-harness.nix { inherit self pkgs; };
  configured = harness.evaluate {
    extensions.workflows = {
      enable = true;
      goals.taskData = "/scratch/fixture/pi-goals";
    };
  };
  defaults = configured.home.file.".pi/agent/defaults/workflows.json".text;
  settings = builtins.fromJSON (builtins.unsafeDiscardStringContext defaults);
in
assert harness.valid configured;
assert settings.goals.taskData == "/scratch/fixture/pi-goals";
assert settings.goals.taskBinary == "${pkgs.taskwarrior3}/bin/task";
pkgs.runCommand "pi-goals-taskwarrior-check"
  {
    nativeBuildInputs = [
      pkgs.nodejs_24
      pkgs.taskwarrior3
      pkgs.util-linux
    ];
  }
  ''
    mkdir -p "$TMPDIR"/{home,config,cache,data,state,run,agent}
    run_tests() {
      env -i \
      PATH="$PATH" TMPDIR="$TMPDIR" \
      HOME="$TMPDIR/home" \
      XDG_CONFIG_HOME="$TMPDIR/config" XDG_CACHE_HOME="$TMPDIR/cache" \
      XDG_DATA_HOME="$TMPDIR/data" XDG_STATE_HOME="$TMPDIR/state" \
      XDG_RUNTIME_DIR="$TMPDIR/run" PI_CODING_AGENT_DIR="$TMPDIR/agent" \
      TASK_BINARY=${pkgs.taskwarrior3}/bin/task FLOCK_BINARY=${pkgs.util-linux}/bin/flock \
      PI_WORKFLOWS_TEST_SDK=${sdkRoot} \
      timeout -k 10s 180s node --experimental-transform-types \
      --import ${./workflows-sdk-resolver.mjs} --test "$@"
    }
    run_tests ${self}/workflows/taskwarrior-goal-backend.test.mjs
    run_tests --test-name-pattern '^Taskwarrior' ${self}/workflows/delegated-service.test.mjs
    run_tests ${self}/workflows/taskwarrior-run-evidence.test.ts
    run_tests ${self}/workflows/goal-question-history.test.ts
    touch "$out"
  ''
