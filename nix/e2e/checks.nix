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
  # Seeds 1..n run in every CI run. Replay one with `--seed N`, see the README.
  fuzz =
    name: first: count:
    mkTest {
      inherit name;
      scenarios = [ "fuzz" ];
      args = "--seed-base ${toString first} --seeds ${toString count} --steps 12";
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
    ];
  };
  e2e-goals = mkTest {
    name = "goals";
    scenarios = [ "goals" ];
  };
  e2e-reload = mkTest {
    name = "reload";
    scenarios = [
      "reload_parent_first"
      "reload_worker_first"
    ];
  };
  e2e-faults = mkTest {
    name = "faults";
    scenarios = [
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
      "regression_903_stuck_reap"
      "regression_906_launching"
    ];
  };
  # #909 needs the accounts and idle-context-warning extensions.
  e2e-routing = mkTest {
    name = "routing";
    scenarios = [ "bug_909_routing_wake" ];
    extraExtensions = {
      accounts.enable = true;
      idle-context-warning = {
        enable = true;
        idleMinutes = 1;
        contextPercent = 1;
      };
    };
  };
  e2e-fuzz-a = fuzz "fuzz-a" 1 3;
  e2e-fuzz-b = fuzz "fuzz-b" 4 3;
}
