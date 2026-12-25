# Handoff: NixOS VM e2e tests (branch `test-nixos-e2e`)

Remove this file before the PR is merged.

## What exists

- `nix/e2e/default.nix` has the shared `mkTest`. It builds a NixOS VM with user `alice`, the real
  Pi, and the extensions installed through `nix/module.nix`. It runs offline, under systemd user and
  tmux. It also has a `deploy` specialisation for reload tests.
- `nix/e2e/checks.nix` defines nine checks, which `flake.nix` adds to `checks.x86_64-linux`:
  `e2e-subagent`, `e2e-jobs-guidance`, `e2e-goals`, `e2e-reload`, `e2e-faults`, `e2e-bugs`,
  `e2e-routing`, `e2e-fuzz-a` (seeds 1-3) and `e2e-fuzz-b` (seeds 4-6). Each fuzz seed runs 12
  steps.
- `legacyPackages.<system>.e2eAgainst` and `nix/e2e/against.sh <rev> [check]` build the same checks
  against another source tree, such as base `56432c5c`.
- `subagent/tui-worker-test-provider.ts` gained an env-gated driven mode (`PI_E2E_CHANNEL_ROOT` plus
  an `E2E_DRIVE:<channel>` marker). It is test-only.
- The driver lives in `nix/e2e/driver/`. `e2e.py` has the World, Agent and steps, plus the faults
  (SIGSTOP, SIGKILL, socket hijack, load, slow or unkillable git and tmux shims). `run.py` runs the
  scenarios. `quint_oracle.py` drives a Quint REPL on `spec/system/system.qnt`. The scenarios are in
  `scenarios/`, and `README.md` explains how the driver works.

## Sandbox results on main-based tree (commit 78fe78e8, run one at a time)

| Check             | Result | Time | Failing scenario and reason                                             |
| ----------------- | ------ | ---- | ----------------------------------------------------------------------- |
| e2e-subagent      | pass   | 131s |                                                                         |
| e2e-jobs-guidance | pass   | 91s  |                                                                         |
| e2e-reload        | pass   | 143s |                                                                         |
| e2e-faults        | pass   | 129s |                                                                         |
| e2e-bugs          | FAIL   | 392s | bug_902_goal_interrupted_start fails from real bug #921. The rest pass. |
| e2e-goals         | FAIL   | 103s | goals fails from real bug #916 (resume refused as worktree activity)    |
| e2e-routing       | FAIL   | 219s | bug_909_routing_wake fails from open bug #909. It passes on PR #910.    |
| e2e-fuzz-a        | FAIL   | 497s | seed 1 hits #920. Seed 3 was a test bug, now fixed (see below).         |
| e2e-fuzz-b        | FAIL   | 554s | seeds 4 and 6 were test bugs, now fixed (see below)                     |

Run one after another, the nine checks took about 38 minutes. The longest check took about 9
minutes. Wall-clock time with all nine running in parallel has not been measured yet.

Scenarios in e2e-bugs on main: 895, 897, 899, 901, 903 and 906 pass, and 902 fails (#921).

Dev runs on base 56432c5c: bug_895 FAIL (expected, the bug is fixed on main). bug_901 pass,
regression_903 pass, bug_902 FAIL (#921, also on base). goals FAIL (#916, also on base). bug_897 and
bug_899 need one clean rerun on base, because the earlier results came from scenario versions that
have since changed. No full sandbox run on base yet.

## Bugs filed (left failing)

- #916: resuming a Goal right after a pause or a blocker is refused as worktree activity.
- #920: a worker that errors while its job runs is reported failed, but the model says it waits
  (fuzz seed 1).
- #921: an interrupted Goal start leaves a run claim, so the paused Goal can never start again.
- #909 was already open. Its scenario fails on main and passes on PR #910 (3f251c47).

## Fuzz changes not yet run in the sandbox (uncommitted until this handoff)

1. `retarget` used to reset `delivered_seen` to 0, so old notices were counted again after a prompt.
   That was the seed 6 false positive. It now counts the notices already in the inbox.
2. The product deliberately sends a `state: "waiting"` notice with `completion: true` when a worker
   delivers its outcome while its job runs (`terminalToken`/`waitingNotificationIdentity` in
   `subagent/tui-native.ts`). The Quint model has no move for it. The fuzzer now accepts such a
   notice only when the model says Waiting. That covers the seeds 3 and 4 false positives. The model
   gap is worth mentioning in the PR.
3. Open question, still under investigation. In dev runs, seeds 3 and 4 now fail with
   `harness moves never happened: ['deliver wN']` after `cancel` of a worker that is Waiting and has
   already sent a waiting notice. The model expects a final notice for the cancelled worker, and
   none arrived within 60s. A cancel of a Running worker does deliver (seed 2 passes). The next step
   is to find out whether the product skips the cancelled notice after a waiting one. If it does,
   that is a real bug: file it and leave it failing. If the cancelled notice arrives with IDs the
   fuzzer doesn't match, fix the fuzzer. A dev run of `--seed 3` was in progress at handoff (log
   `/tmp/pae-e2e-fuzz/log-3.txt`, results in `/tmp/pae-e2e-fuzz/out/results/xchg-out/`). Look at the
   parent inbox notices in `trace.jsonl` after the `cancel` op. Update: that `--seed 3` run finished
   and reproduced the failure (`deliver w3` never happened, w3 is `cancelled`). Its results are kept
   in `/tmp/pae-e2e-fuzz/out/results/xchg-out/`.

## Next steps

1. Settle item 3 above, as a bug report or a fuzzer fix.
2. Rerun the fuzz checks in the sandbox:
   `timeout 1800 nix build -L --no-link .#checks.x86_64-linux.e2e-fuzz-a` (then `-b`).
3. Measure parallel wall-clock time, which should stay at or under about 20 minutes:
   ```sh
   time timeout 2400 nix build -L --no-link --max-jobs 9 $(for c in subagent jobs-guidance \
     goals reload faults bugs routing fuzz-a fuzz-b; do echo .#checks.x86_64-linux.e2e-$c; done)
   ```
4. Run the base table with `nix/e2e/against.sh 56432c5c e2e-bugs`, plus `e2e-goals` and the others.
5. Remove this file, push, then open the PR. Don't merge it. It needs the results table, the fuzz
   seed count (6 seeds, 12 steps each, about 1.5 to 4 minutes per seed), the wall-clock time and
   issues #916, #920 and #921.

## Dev-mode commands (fast iteration, no sandbox rebuild)

- Main: `E2E_DEV_TIMEOUT=3000 E2E_TIMEOUT=3200 /tmp/pae-e2e-run/run.sh <scenario...>`. The log goes
  to stdout, and the results land in `/tmp/pae-e2e-run/out/results/xchg-out/<scenario>/`.
- Base 56432c5c: `E2E_DRIVER=/tmp/pae-e2e-driver-base /tmp/pae-e2e-base/run.sh <scenario...>`
- Fuzz: `E2E_DEV_ARGS="--seed N --steps 12" /tmp/pae-e2e-fuzz/run.sh fuzz`. Use at most two seeds
  per run, because the prebuilt dev driver stops after a 12-minute global timeout.
- Dev mode copies the driver scripts in from `nix/e2e/driver`, so script edits need no rebuild.
