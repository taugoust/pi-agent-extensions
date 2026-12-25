# NixOS e2e continuation checkpoint

Remove this file before final publication.

## Repository and publishing

- Local branch is `test-nixos-e2e`, rebased onto origin/main `6bc15566`.
- The branch includes `d3bbd137`, `21fb6e1b` and the four rebased original commits.
- The old remote branch diverges. Do not force-push it. Parent authorized publishing HEAD to fresh
  remote branch `test-nixos-e2e-v2` and opening a PR from that. Leave the old remote alone.
- Parent owns the nix-config pin update. Do not touch another repository. Do not merge the PR.

## Implemented

- Fifteen checks. Fuzz is now `e2e-fuzz-1` through `e2e-fuzz-6`, one seed and 12 steps per VM.
- Added #913 idle-decision with delayed status RPC, #915/#918 real five-minute quiet periods, #923
  ancestor prompting a descendant, and #925 deployed worker bundle A to B.
- #925 is part of e2e-reload. The VM test builds two real source/bundle generations. Only those
  test-built copies append a passive module-load marker to tui-worker-extension.ts. No product
  source or policy in the repository is changed. The scenario also checks a coordinator in goal_wait
  with a running child, and that child's completion after reload.
- The VM does not load Paseo bridge. Its #108/#109 handoff is explicitly not covered.
- Batched pure Quint guard queries without changing ordered operation choices. Equivalence was
  checked across 12 lifecycle states. Reference queries took 87.333s, batched queries 4.525s.
- Fuzz result and complete replay traces are printed as E2E*FUZZ*\*\_JSON as well as saved to files.
- Late tool results now fail their deadline even if they arrive just before a polling read.
- Goals waits for the scripted initial goal_wait result before exercising pause/resume. Startup
  interruption remains a separate scenario. Structured statuses replace two prose checks.

## Latest fixture changes

- `default.nix` scopes source inputs with builtins.path. Product source excludes nix/e2e and this
  handoff, so result documentation does not rebuild runtime bundles. Provider, scripts and specs
  have separate stable source paths.
- Only e2e-reload sets withDeploy=true. Other checks need no second Home Manager/system evaluation.
- The resume race helper now gates tmux inspection and guarded removal, not Git. Automatic reaps
  retain worktrees and need not call Git. It asserts the durable reap intent before releasing
  resume. The stuck variant holds a tmux subprocess that ignores SIGTERM.
- The slow Git load scenario now asserts that Git calls actually passed through its fault.
- The existing E2E-only provider now re-prepends the shim directory after Pi's packaged wrapper
  prepends Nix tools. Readiness JSON records commandPath. Parent approved this test-only change.
- #925's descendant status now uses job_id. The public status tool rejects child_id.
- Run nix fmt, syntax/line checks and commit, then validate the fresh drivers.

## Critical fixture correction

Some managers cache absolute executable paths, but native TuiWorkerTmux uses bare tmux. Stable
wrappers alone still missed it because the packaged Pi puts its Nix tools ahead of the test PATH.
World.setup installs pass-through wrappers before Pi starts and fault setters atomically replace
separate shell fragments. The E2E-only provider must restore their PATH priority. Do not change
product lookup. Wrapper delay/reset was unit-checked using a cached absolute Git executable.

Both earlier #901/#903 fixture attempts missed the inspection gate. Do not count them as negative
controls. The latest helper waits for actual automatic tmux removal and its durable reap intent.

## Completed runs

Both requested pre-rebase fuzz checks were rerun, one at a time under timeout.

| Seed | Result | Seconds | Detail                                                                    |
| ---- | ------ | ------- | ------------------------------------------------------------------------- |
| 1    | FAIL   | 223     | Resumed worker start did not arrive. Later main run reached #920 instead. |
| 2    | pass   | 451     |                                                                           |
| 3    | FAIL   | 283     | #931 cancelled waiting worker never delivers final notice                 |
| 4    | FAIL   | 278     | #931                                                                      |
| 5    | pass   | 274     |                                                                           |
| 6    | pass   | 282     |                                                                           |

Raw logs are `/tmp/pae-e2e-pre-fuzz-a.log` and `-b.log`.

A full main trial at test commit 21fb6e1b ran all 15 VMs with --max-jobs 15. Build wall clock was
1021s. Host load reached about 70 on 12 CPUs. This was too much concurrency. Several scenarios
failed earlier from startup/RPC timing and must be rerun at bounded concurrency without relaxing
deadlines. The real stall scenario passed in 773.5s. Seeds 1 and 4 reproduced #920/#931, and 2, 5, 6
passed. #902 reproduced #921. The #901/#903 injection was invalid in that trial.

Complete trial logs, summaries and fuzz traces are under `/tmp/pae-e2e-main-21fb/`. Machine-readable
all-scenario results are `results.json`. The drv map is `/tmp/pae-e2e-main-21fb-drvs.json`.
`/tmp/pae-e2e-summarize.py MAP OUTDIR` collects retained nix logs into the same structure.

## Dev fixture run

Job `job-699a115a2d4065c982ab8e9c` finished. It used the older provider without PATH restoration.
#901/#903 missed the inspection gate. #925 observed A after both idle worker reloads, as expected on
main, but its final status call used invalid child_id and prevented the survival assertion. The
status call is fixed. Do not count this as a completed #925 survival check.

Artifacts are `/tmp/pae-e2e-continuation-fixtures/out-state.c9NDPN/results/xchg-out/`. The driver
link `/tmp/pae-e2e-driver-continuation` needs rebuilding for the provider PATH change. Build
e2e-reload.driver and e2e-routing.driver in one timed build, then run them one VM at a time. Dev
runs must mkdir their output directory before passing -o. Use private TMPDIR and XDG_RUNTIME_DIR.
Pass E2E_DEV_DRIVER=$PWD/nix/e2e/driver so Python edits need no VM rebuild.

## Issues and remaining work

- Open real failures remain #916, #920, #921, #931 and #925. #931 was filed this continuation.
- Existing background output bug #783 was reconfirmed in code and commented, then labelled bug.
  from/start and match run after boundedTail. Use nix log for complete build logs.
- Validate the new resume race. It must pass main, fail pre-#901 (e.g. 56432c5c), and its stuck
  variant must fail afc58799 before db1e093c bounded the wait. Do not accept a missing fault.
- Run the full final main suite again with bounded concurrency, one nix build command at a time
  under timeout, --keep-going and --keep-failed. Measure the whole wall clock. Aim around 20 min.
- Run the pre-fix scenario table. Generic base 56432c5c is suitable for the old fixes, but #903's
  bounded-wait negative control needs afc58799. New #913/#915/#918/#923 need their pre-fix evidence.
- #925 fix branch is fetched as origin/fix-worker-extension-store-path at 0c24565c. Product fix is
  b4852f26. Run the same reload scenario/check against it and record both main and fix results.
- Parent also requested coverage for new Goal-start, worker-wake and jobs fixes if they land before
  finishing. Main is still 6bc15566 as of the latest fetch. #930 is #929, not the #925 fix.
- Keep real failures red and linked. Do not add product guards, skip cases or soften deadlines.
- Finish a results table for every scenario, including main/pre-fix revisions, fuzz seeds/runtimes
  and parallel wall clock. Remove this handoff, format, commit, push v2 and open an unmerged PR.
- Report to parent in six lines and use task_outcome. Parent handles pane cleanup and the pin.
