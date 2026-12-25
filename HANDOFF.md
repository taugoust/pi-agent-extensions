# NixOS e2e continuation checkpoint

Remove this file before final publication.

## Repository and publishing

- Branch `test-nixos-e2e` is rebased onto origin/main `6bc15566`.
- Commits include `30a65e3a`, `d3bbd137`, `21fb6e1b` and the four rebased original commits.
- Current edits add #896/#900 and #934 cases, a passive successor-entry observation, and fixture
  fixes.
- The old remote branch diverges. Parent authorized publishing to fresh remote `test-nixos-e2e-v2`.
  Never force-push the old branch. Open a PR and do not merge.
- Parent owns the nix-config pin. Do not touch another repository.

## Implemented checks

Fifteen checks. Fuzz is `e2e-fuzz-1` through `e2e-fuzz-6`, one seed and 12 steps per VM. Added
scenarios for #913, #915/#918, #923, #925, #934 and #896/#900. Existing launching compatibility
regression stays. #896/#900 is the actual #906 negative control, not that compatibility case.

The VM uses real Pi and pae offline through the Home Manager module. Only e2e-reload builds a second
system specialization. Product, scripts, provider and specs use separate scoped inputs so result
notes do not rebuild runtime bundles. The product source excludes nix/e2e and this handoff.

A/B test-built bundles append a passive module-load marker to tui-worker-extension.ts. A new passive
launchSuccessor-entry marker is also patched only into test-built copies. Parent explicitly approved
both. There are no waits, manager state changes or product policy guards in those markers. Paseo
bridge is not loaded. Its #108/#109 reload handoff is explicitly not covered.

Pure Quint guards are batched. Ordered choices were checked equal across 12 lifecycle states.
Reference queries took 87.333s, batched 4.525s. Fuzz logs retain E2E*FUZZ*\*\_JSON result/replay
data. Late tool results fail their deadlines. The #896 case latches a missed short deadline, then
drains its late result so other controls also get tested on the pre-fix revision. It never clears
failure.

## Fault fixture details

World installs stable git/tmux pass-through shims before Pi starts. Fault setters atomically replace
separate shell fragments. The real packaged Pi prepends Nix tools, so the existing
PI_E2E_CHANNEL_ROOT-only test provider re-prepends World’s shims and records commandPath in
readiness JSON. Parent approved this test-provider change. Never change product tmux lookup.

The #901 helper has not yet been proved. Its first pane-inspection hold previously tripped its own
5s timeout before auto-reap reserved, about 10s later. Stuck-case passes from that early error are
NOT valid negative controls. Latest helper skips the first inspection, gates the next one, holds the
automatic reap’s first inspection after its durable prepare_reap record, and now requires the
passive successor-entry marker. It uses no internal manager call or state replacement.

Parent timeboxed this investigation to about 30 more minutes. If it remains unproved, explicitly
mark #901 unproven in the table and finish/open the PR rather than keep chasing it indefinitely.

## Results retained so far

Both requested pre-rebase fuzz checks were rerun, sequentially under timeout.

| Seed | Result | Seconds | Detail                                                      |
| ---- | ------ | ------- | ----------------------------------------------------------- |
| 1    | FAIL   | 223     | Resumed start missing. Later main run reached #920 instead. |
| 2    | pass   | 451     |                                                             |
| 3    | FAIL   | 283     | #931 cancelled waiting worker loses final notice            |
| 4    | FAIL   | 278     | #931                                                        |
| 5    | pass   | 274     |                                                             |
| 6    | pass   | 282     |                                                             |

Logs are `/tmp/pae-e2e-pre-fuzz-a.log` and `-b.log`.

Full main trial at test commit 21fb6e1b ran all 15 VMs with --max-jobs 15 in 1021s. Host load
reached about 70 on 12 CPUs. Some early startup/RPC failures need a bounded-concurrency rerun.
Stalls passed in 773.5s. Seeds 1/4 hit #920/#931; 2/5/6 passed. #902 hit #921. The #901/#903 fault
was invalid in that run. Subagent_single and fuzz 3 hit real #934, not just load noise.

All trial logs, summaries and replay traces are `/tmp/pae-e2e-main-21fb/`, especially results.json.
Drv map is `/tmp/pae-e2e-main-21fb-drvs.json`. `/tmp/pae-e2e-summarize.py MAP OUTDIR` collects nix
logs.

Dev artifacts are `/tmp/pae-e2e-continuation-fixtures/out-state.*/results/xchg-out/`.

- c9NDPN. Old provider missed #901/#903 faults. #925 saw A twice, then invalid child_id status.
- cCu2iK. PATH fixed, but initial inspection timed out. #925 saw A twice and coordinator got its
  child completion. goal_complete then refused because the child had not been reaped. This is now
  fixed with coordinator-owned reap before goal_complete. Public status now uses job_id.
- aoOO7X. Early reap barrier still hit the first inspection timeout. #934 deterministic 3s
  capability delay reproduced the one-second-probe refusal in 1.25s. Keep it failing on main.

No VM job is currently required to remain running. Parent handles pane cleanup.

## Next

1. Format, syntax/line-check and commit current edits. Marker transformation was smoke-tested on
   HEAD, 56432c5c, afc58799 and the #925 fix source.
2. Build `/tmp/pae-e2e-driver-matrix.nix` under timeout. It creates named driver links for main,
   base, pre-bounded-reap and the #925 fix. Required env vars are E2E_ROOT, E2E_TEST_REV,
   E2E_BASE_REV, E2E_BOUNDED_REV and E2E_BUNDLE_FIX_REV. Use full git rev-parse values.
3. Run #901/#903 on main, then genuine pre-fix controls if the marker is reached. Use the timebox.
   Base 56432c5c is pre-#901. afc58799 is before db1e093c bounded the stuck reap wait.
4. Run main routing/#913. #913 now waits for the worker’s idle response and warms the parent at 40s
   while preserving the worker’s full 75s idle period, so a root UI warning cannot hide the worker’s
   question. Do not soften the worker’s completion or control deadlines.
5. Run #925 on main and the fetched fix branch origin/fix-worker-extension-store-path, currently
   0c24565c with product fix b4852f26. Check both marker B and Goal/child survival.
6. Run every final main e2e check again, one build command at a time under timeout with
   --keep-going/--keep-failed and bounded concurrency. Measure whole wall time near/below 20 min.
7. Complete the pre-fix table. Run the same scenarios against 56432c5c and precise pre-fix sources
   where needed. No false claims from older fixtures that passed without injecting a fault.
8. Fetch main again. Parent wants new Goal-start, worker-wake and jobs fixes covered if they land.
   #930 is #929, not the #925 fix. Main was still 6bc15566 at the last fetch.
9. Keep open #916/#920/#921/#931/#925/#934 failures red and linked. Do not weaken or skip tests.
10. Write the per-scenario main/pre-fix table, seeds/runtimes and parallel wall clock. Remove this
    handoff, format, commit, push v2 and open an unmerged PR. Report to parent in six lines and
    task_outcome. Parent owns the pin and pane cleanup.

Harness findings were filed/commented, not fixed. #931 was filed here. Existing #783 output
truncation was reconfirmed and commented. Existing #934 got the VM reproduction comment and bug
label. #783 and #934 are both labelled bug. Use nix log for full logs because background_job
from/match currently runs after boundedTail (#783).
