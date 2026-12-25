# The e2e-* checks. Each one is its own VM, so they run in parallel on one builder.
# See nix/e2e/README.md for the scenarios and how to run them against another revision.
{
  pkgs,
  home-manager,
  paeSrc,
  e2eSrc,
  piPackage,
}:
let
  e2e = import ./default.nix {
    inherit
      pkgs
      home-manager
      paeSrc
      e2eSrc
      piPackage
      ;
    inherit (pkgs) quint;
  };
  inherit (e2e) mkTest;
  idleExtensions = {
    accounts.enable = true;
    idle-context-warning = {
      enable = true;
      idleMinutes = 1;
      contextPercent = 1;
    };
  };
  # One seed per VM avoids serializing the slow seeds. Replay with `--seed N`.
  fuzz =
    seed:
    mkTest {
      name = "fuzz-${toString seed}";
      scenarios = [ "fuzz" ];
      args = "--seed ${toString seed} --steps 12";
      timeout = 1200;
    };
in
{
  e2e-subagent = mkTest {
    name = "subagent";
    scenarios = [
      "subagent_single"
      "subagent_parallel"
      "subagent_worktree"
      "subagent_foreground"
      "subagent_prompt"
      "subagent_cancel_resume"
    ];
  };
  e2e-jobs-guidance = mkTest {
    name = "jobs-guidance";
    scenarios = [
      "jobs_parent"
      "jobs_worker"
      "guidance"
      "bug_923_descendant_prompt"
    ];
  };
  e2e-goals = mkTest {
    name = "goals";
    scenarios = [ "goals" ];
  };
  e2e-reload = mkTest {
    name = "reload";
    withDeploy = true;
    scenarios = [
      "reload_parent_first"
      "reload_worker_first"
      "bug_925_worker_bundle"
    ];
  };
  e2e-faults = mkTest {
    name = "faults";
    scenarios = [
      "bug_896_controls"
      "fault_sigstop"
      "fault_sigkill"
      "fault_socket"
      "fault_parent_restart"
      "fault_load"
    ];
  };
  # One scenario per recent live bug. Each fails on the revision before its fix.
  e2e-bugs = mkTest {
    name = "bugs";
    scenarios = [
      "bug_895_error_wake"
      "bug_897_cancel_stops"
      "bug_899_prompt_lost"
      "bug_901_resume_successor"
      "bug_902_goal_interrupted_start"
      "bug_929_lost_live_start"
      "bug_894_cancelled_start"
      "regression_903_stuck_reap"
      "regression_906_launching"
      "bug_934_cleanup_probe"
    ];
  };
  # #909 needs the accounts and idle-context-warning extensions.
  e2e-routing = mkTest {
    name = "routing";
    scenarios = [ "bug_909_routing_wake" ];
    extraExtensions = idleExtensions;
  };
  e2e-idle-decision = mkTest {
    name = "idle-decision";
    scenarios = [ "bug_913_idle_decision" ];
    extraExtensions = idleExtensions;
  };
  e2e-stalls = mkTest {
    name = "stalls";
    scenarios = [ "bug_915_918_stalls" ];
  };
  e2e-fuzz-1 = fuzz 1;
  e2e-fuzz-2 = fuzz 2;
  e2e-fuzz-3 = fuzz 3;
  e2e-fuzz-4 = fuzz 4;
  e2e-fuzz-5 = fuzz 5;
  e2e-fuzz-6 = fuzz 6;
}
