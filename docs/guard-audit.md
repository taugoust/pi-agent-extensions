# Guard audit

This audit covers `subagent/`, `shared/quiet-state.ts`, `shared/session-routing.ts`, the worktree
reap code in `shared/`, the `openai-accounts` routing checks, `workflows/`, `background-job/` and
`idle-context-warning/`. It lists every place that refuses, blocks, waits or retries silently, says
what it protects and gives a verdict.

Line numbers before the change refer to `main` at `4f360ebc`. The branch is rebased on `e3a8956c`.
Line numbers in the appendices refer to this branch.

## Rule

A guard is kept only if it protects one of these.

- Worktree safety. Uncommitted or unpushed work is never lost, and a dirty or unpushed worktree is
  never deleted.
- Draft isolation.
- Approval or permission authority. This includes which session may control a worker, job or Goal,
  and which account a request runs on.
- No duplicate side effects, such as running a prompt, launch, reap or tool twice.
- Data integrity on disk.

An operation is never refused because another one is in flight. It joins the same operation, or
waits its turn up to a deadline and then fails with a plain error. A kept guard names the concrete
bad outcome it prevents, not only its category.

## Method

1. Every non-test source file in scope (275 files, about 115k lines) was searched for refusal
   wording next to a `throw`, `reject` or failure result. That found 407 sites. Each one was put
   into a family by hand-written rules, and the sites those rules missed were placed by hand. Each
   family states the concrete bad outcome it prevents. They are listed in Appendix A.
2. Every silent `catch` and `.catch(() => …)` was listed. That found 349 sites, listed in Appendix
   B. Each is explained by its own comment where it has one, otherwise by what its `try` does. The
   ones those rules did not explain were read by hand. The ones that hid a failure that stops
   progress were changed.
3. Waits on queues, flights, locks, reaps, observation, child processes and sockets were traced by
   hand. They are in the Waits section.
4. Identity and epoch rechecks after awaits were checked one family at a time. A recheck was kept
   only where a concrete bad outcome could be named. Rechecks of values that can't change, or that
   an earlier check or the file's own key already covers, were deleted.

#910 already landed the two fixes for #909. `getProfile` follows a newer parent route revision, and
wake admission failures are reported once per cause and reach the parent. This PR does not repeat
them.

## Concurrency refusals now join or wait

| Before (`4f360ebc`)                                                      | Refusal                                                                     | Now                                                                                                                      |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `subagent/tui-native.ts:9979`                                            | "Group reap is already in progress"                                         | A second reap of the group joins the first and returns when it ends                                                      |
| `subagent/tui-native.ts:9980`, `native-lifecycle-control-machine.ts:191` | "Worker control is unavailable while group reap is in progress"             | Prompt, resume, verify, promote and others wait for the reap, up to 60 s, then go on or fail plainly                     |
| `subagent/tui-native.ts:8061`                                            | "Worker cleanup is already in progress" (cancel during an automatic reap)   | Cancel joins the reap, which stops the worker, and returns its result                                                    |
| `subagent/tui-native.ts:8063`                                            | "Worker cancellation is already in progress"                                | A second cancel joins the first                                                                                          |
| `subagent/tui-native.ts:9983`, `:9985`, `:10223`                         | "Worker cancellation or stop is already in progress"                        | Waits for the cancel, then says plainly that the worker was cancelled, or resumes it as #907 does                        |
| `subagent/headless-foreground.ts:4547`                                   | "Reap is running. Retry after its notice"                                   | Waits for the reap, up to 60 s. A second reap joins it                                                                   |
| `subagent/headless-foreground.ts:4940`                                   | "A resume is already in progress for this task"                             | Waits for the first resume, then runs again against the new attempt                                                      |
| `subagent/headless-foreground.ts:3390`, `:4908`                          | "Foreground worker is still starting"                                       | Waits until the initial prompt is confirmed, up to 60 s (the #919 failure)                                               |
| `subagent/headless-foreground.ts:3468`                                   | "Initial prompt dispatch is being confirmed. Retry Stop"                    | Stop waits for the dispatch to settle, then stops                                                                        |
| `workflows/service.ts:2186`                                              | "Finish pending workflow/permission operations before saved-Goal mutations" | Every saved Goal control goes to the registry lane. The lane, request IDs and the start admission stop a duplicate start |
| `subagent/native-rpc.ts:775`, `native-rpc-machine.ts:88`                 | "Another child control request is in progress. This prompt was not sent"    | The prompt waits its turn, up to 30 s, then fails plainly                                                                |

Kept, with the reason they can't wait:

| Site                                                           | Refusal                                                                  | Why it stays                                                                                                                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subagent/tui-native.ts` `reapGroupOnce`                       | "Group reap is already in progress"                                      | Only a reaping flag left on disk by another process reaches it. Two processes reaping one group would race on its worktree cleanup                          |
| `subagent/tui-native.ts` `reapGroupOnce`, `tui-worker-tmux.ts` | "Group is busy", "Worker is active. Refusing reap"                       | Reap would kill a running turn and lose its unsaved work. This is state, not another operation. Force reap exists                                           |
| `background-job/watch.ts:277`                                  | "Watch cleanup is in progress"                                           | The owner is settling and its settle step would delete the new watch. There is no flight to join, only a marker on disk                                     |
| `subagent/verification-machine.ts:172`                         | "Verification cleanup must finish before starting another check"         | A dispatched job of an earlier check may still run. A second check would run next to it on the same workspace. There is no flight in memory after a restart |
| `openai-accounts/accounts.ts:432`                              | "Sign-in for this Pi account is already in progress"                     | A second OAuth flow for the same account would race the first on the stored credential                                                                      |
| `workflows/goal/mutations.ts:142`                              | "Finish pending permission/workflow operations before changing the goal" | Chat Goal mutations arrive on a synchronous event, so they can't wait. The refusal is plain                                                                 |
| `workflows/goal-review-registration-machine.ts:55`             | "Goal reference registration already in progress"                        | Unreachable. Registrations already run one at a time in a lane                                                                                              |

## Worktree reap observes only the workers that use the worktree

| Before (`4f360ebc`)                                     | What it did                                                                                                                                                                 | Now                                                                                                                                   |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `subagent/tui-native.ts:9081` `inspectWorktreeActivity` | Read the manifest of every worker of the owners and observed every worker whose checkout lay anywhere under the worktree, including workers in other worktrees nested in it | Workers whose recorded checkout is outside the worktree, or in a nested worktree, are skipped before anything is read                 |
| `subagent/tui-native.ts:3681` `groupSnapshot`           | Refused with "Descendant activity changed" when any group of the owners changed during observation                                                                          | Only groups with workers in these worktrees and the reap's own groups are compared                                                    |
| `subagent/tui-native.ts:3709` activity loop             | One worker that could not be observed refused the whole automatic reap                                                                                                      | That worktree is kept, the rest of the reap goes on, and the reason names the worker (`native-reap-policy-machine.ts` `activityOnly`) |

## Reap keeps reused worktrees without waiting for their workers

The caller's 30 s reply deadline now covers the whole reap request, including descendant
observation, refresh and queue admission. A slow request returns with cleanup still running. Its
success or refusal follows as a notice. Cancelling the wait does not abandon cleanup already
started.

A pending or launching worker reserves its intended checkout before its endpoint is ready. Reap
keeps that checkout without probing the new worker. A live worker's checkout is kept too. The
cleanup report names the worker and path, including when that reused checkout is dirty. A finished
worker is retired even when its worktree cannot be deleted. Every structured deletion refusal
becomes a kept-worktree report with its reason. Native and headless workers use the same report
conversion. Generic worker, job and owner failures still refuse. Other workers in the group can
still be reaped. Dirty work, unpushed commits, Draft isolation and approval authority stay
protected. The lower deletion checks and the existing force audit behavior are unchanged. This fixes
#867.

## Finished background workers reap automatically

Verification, Goal assignment and worktree cleanup no longer exclude a finished background worker
from automatic reap. Process-exit, completion-delivery and descendant-cleanup evidence still apply.
A live Goal coordinator or a worker waiting on jobs is not a finished worker.

Automatic cleanup keeps dirty, unfinished, unmerged or reused worktrees and reports each path with
its reason. A retained descendant no longer stops cleanup of independent merged trees. Manual
deletion keeps its existing safety policy and may remove a clean pushed checkout while keeping its
unmerged branch. A dead worker's recorded checks remain historical evidence. Automatic cleanup
neither reruns those checks nor fabricates a verification bypass. Goal records, outcomes, sessions
and reports stay available for inspection and later resume. The completion notice no longer tells
the parent to reap finished workers by hand. This fixes #932.

## Capability probes use the caller's deadline

Cleanup and prompt capability probes no longer impose a separate 1 s cap. They use the caller's
bounded socket budget. Worker IPC waits and progress extensions now use `shared/deadline.ts` instead
of a local timeout loop. A receipt still distinguishes an accepted request from an undelivered one.
No uncertain mutation is replayed. A regression delays the cleanup probe by 2.2 s and succeeds
within the caller's 8 s budget. This fixes #934.

## Identity and epoch rechecks after awaits

| Family                                   | Before (`4f360ebc`)                                   | Verdict                     | Concrete reason                                                                                                                                                                                                                       |
| ---------------------------------------- | ----------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Initial dispatch recovery, input         | `tui-native.ts:10054`, `:10065`                       | cut                         | The child is found by its ID, which is unique per attempt. The manifest is read from that child's own directory. The epoch already feeds the recovery policy                                                                          |
| Initial dispatch recovery, after awaits  | `tui-native.ts:10092`                                 | trimmed                     | Owner, group, attempt, manifest and current-attempt rechecks can't change in this flow, so they are cut                                                                                                                               |
| Initial dispatch recovery, after awaits  | `tui-native.ts:10092`                                 | keep launch record and reap | A refresh can record the launch meanwhile. Reconciling from the old record would undo that and let a second attempt start next to the worker. A reap or session cleanup that took its inventory must not see the launch record change |
| Initial dispatch recovery, disk manifest | `tui-native.ts:10108`                                 | cut                         | It re-read the same file that `manifest()` had just read                                                                                                                                                                              |
| Acceptance amendment, input              | `tui-native.ts:10227`, `:10267`                       | cut                         | Same as recovery input. The epoch is irrelevant to attempt-level criteria                                                                                                                                                             |
| Acceptance amendment, after awaits       | `tui-native.ts:10295`, `:10476`                       | keep revision and reap      | A second amendment from the same revision would overwrite this one. A reap must not see criteria change under it. The other conditions are cut                                                                                        |
| Acceptance amendment, retained worker    | `tui-native.ts:10339`                                 | keep epoch only             | Evidence of another worker run could clear the pending fence of an amendment that was applied. The rest re-read the same manifest                                                                                                     |
| Acceptance amendment, retained epochs    | `tui-native.ts:10342`                                 | cut                         | The receipt digest already ties the evidence to this request                                                                                                                                                                          |
| Idle decision                            | `tui-native.ts:10482`, `:10485`, `:10504`             | cut                         | #914 already dropped the status probe. The worker accepts a decision only for its own pending request ID, so the input recheck and the after-the-fact cancel check only turned an applied decision into an error                      |
| Cancel record                            | `tui-native.ts:8151`, `:8174`                         | cut                         | The operation key is built from the same fields the reuse check compares, so it can't differ. Cancels of one worker now join, so nothing else writes this record                                                                      |
| Reap request ID                          | `tui-native.ts:3458`                                  | keep one condition          | An unresolved request of another kind keeps its ID, so the worker never gets a second cleanup request for one generation. The field compares are cut                                                                                  |
| Goal executor attempt                    | `goal-executor.ts:197`, `:423`, `:438`                | cut                         | `handle.identity` is a plain property set once. The binding's identity is a copy of it                                                                                                                                                |
| Goal RPC after the handler               | `goal-rpc.ts:83`                                      | cut                         | The request had already run. Reporting a failure made the caller run it again                                                                                                                                                         |
| Group records on disk                    | `tui-native.ts` `save`, `adoptDiskGroup`              | keep                        | The manager would overwrite a record another process changed, losing that owner's state                                                                                                                                               |
| Reap of a descendant                     | `tui-native.ts` `reapStoppedDescendants`, `reapChild` | keep                        | The descendant's owner came back meanwhile. Reaping would kill another session's live worker                                                                                                                                          |
| Worker status, tombstone and artifacts   | `tui-native.ts` `observe`, `retainedArtifact`         | keep                        | A reply or file from another run of the worker would mark this run reaped or read a path outside the worker's directory                                                                                                               |
| Process and pane identity                | `tui-worker-tmux.ts` signal and pane checks           | keep                        | Without them a reused PID or pane of another process is signalled or closed                                                                                                                                                           |
| Chat Goal identity                       | `shared/goal-admission-policy.ts`, `workflows/goal/`  | keep                        | A call meant for a replaced Goal or an earlier run would act on the current one. Revision-only changes were cut in the first pass                                                                                                     |
| Saved Goal PR registration               | `workflows/delegated-goal-machine.ts` `revision`      | keep                        | A PR checked against one stopped attempt and its origins would be registered on a different attempt (Draft isolation)                                                                                                                 |

## Silent catches that hid a stop

| Before (`4f360ebc`)                             | Catch                                                      | Now                                                                    |
| ----------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------- |
| `subagent/tui-native.ts:1983`, `:1996`, `:7195` | Every-second refresh `.catch(() => undefined)`             | A refresh that keeps failing is reported once per cause to the session |
| `subagent/tui-native.ts:1988`                   | Retention and dead-owner cleanup `.catch(() => undefined)` | Reported once per cause                                                |
| `subagent/tui-native.ts:7212`                   | Foreground cancel after Escape `.catch(() => undefined)`   | Reported. Before, a cancel that failed left the worker running unseen  |
| `subagent/headless-foreground.ts:701`, `:704`   | Every-second refresh `.catch(() => undefined)`             | Reported once per cause, waking the session                            |
| `shared/quiet-state.ts` admission               | (fixed by #910)                                            | Reported once per cause and forwarded to the parent                    |

`openai-accounts/accounts-protocol.ts:83` still drops a topology reply when building it fails. Its
reply type has no error form and the requester has its own timeout. Changing the protocol would
touch other repositories, so it is left and listed in Appendix B.

## Cut in the first pass

| Before (`4f360ebc`)                                                                         | What it did                                                                                                                                                            | Why it is cut                                                                                                                                                                                               | Commit                                                           |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `openai-accounts/accounts.ts:171`, `:189`                                                   | Bound requests were blocked when only the route revision changed                                                                                                       | Revision-only change. Owner, provider and account changes are still refused                                                                                                                                 | Stop blocking requests when only the route revision changed      |
| `idle-context-warning/index.ts:280`                                                         | Compaction identity included the route revision, so a republished route cancelled compaction                                                                           | Revision-only change                                                                                                                                                                                        | Stop blocking requests when only the route revision changed      |
| `workflows/delegated-goals.ts:599`, `:1134`, `workflows/delegated-goal-machine.ts:558`      | Every saved Goal action was refused when its expected revision was old. Only host PR registration keeps it                                                             | Pause, resume, clear, edits and budget are last-writer-wins. Request IDs and intents still stop duplicates                                                                                                  | Drop saved Goal revision checks                                  |
| `workflows/delegated-goals.ts:1064`                                                         | Pause and clear rewrote their expected revision to pass the check above                                                                                                | State that only existed for the cut check                                                                                                                                                                   | Drop saved Goal revision checks                                  |
| `workflows/service.ts:2001`-`2033`, `workflows/saved-goal-control.ts:216`-`247`             | The seen-revision map, `rejectIfChangedSinceSeen`, `changedSinceSeen`, `savedGoalRetry` and `savedEditConflict`                                                        | Stale-view refusal of edits                                                                                                                                                                                 | Drop saved Goal revision checks                                  |
| `workflows/service.ts:2274`-`2349`                                                          | Revision retry loop for lifecycle and edit actions                                                                                                                     | Existed only to retry the cut revision check. The host PR retry path stays                                                                                                                                  | Drop saved Goal revision checks                                  |
| `workflows/service.ts:1388`, `:1655`, `:1663`, `:1826`                                      | UI start/resume, review preview and legacy Goal controls compared revisions                                                                                            | Stale-view refusal. Identity and activation checks stay                                                                                                                                                     | Drop saved Goal revision checks                                  |
| `subagent/tui-native.ts:9481`                                                               | Every reap read all worker records and refused if any unrelated one was unreadable                                                                                     | No longer gates worker retirement. Worktree deletion still observes the managed activity inventory                                                                                                          | Let reap go ahead past unrelated unreadable worker records       |
| `subagent/tui-native.ts:3348`                                                               | "Descendant ownership changed during reconciliation"                                                                                                                   | Unreachable. The line before already skipped other owners                                                                                                                                                   | Let reap go ahead past unrelated unreadable worker records       |
| `background-job/index.ts:1160`                                                              | Read-only job lists failed with "ancestry changed" when any worker started or ended during the scan                                                                    | Gate on unrelated workers                                                                                                                                                                                   | Stop refusing read-only job reads when unrelated state changes   |
| `background-job/index.ts:1256`, `:1270`, `background-job/manager.ts:1677`                   | Read-only job reads compared the whole job record and the ancestry before and after the read                                                                           | Re-verified what was checked. Ownership is still checked under the store lock                                                                                                                               | Stop refusing read-only job reads when unrelated state changes   |
| `shared/goal-admission-policy.ts:455`                                                       | Chat Goal controls, task updates, completion and waits were refused when the Goal's revision moved                                                                     | Stale-view refusal. A replaced Goal or a new run of it is still refused                                                                                                                                     | Let chat Goal controls apply to a newer revision of the same run |
| `subagent/task-name-machine.ts:75`                                                          | A rename was refused when someone else renamed the task first                                                                                                          | Last-writer-wins                                                                                                                                                                                            | Let a task rename apply to the current name                      |
| `shared/merged-worktree-reap-machine.ts:189`, `:242`, `shared/worktree-host-machine.ts:190` | Reap refused with "Worktree identity changed" when a worker only checked out another branch in its worktree. A clean worktree with every branch pushed was left behind | Not worktree safety, which is about dirty or unpushed work. Reap now judges the checked-out commit. It removes the worktree when that commit is merged or pushed and otherwise keeps it with a plain reason | Let reap remove a clean worktree that switched branches          |
| `shared/merged-worktree-reap-machine.ts:313`                                                | A clean worktree whose recorded branch was pushed but not merged was kept                                                                                              | The work is safe on the remote. The worktree is removed and the local branch is kept, with the reason in the report                                                                                         | Let reap remove a clean worktree that switched branches          |
| `subagent/tui-native.ts:9920`-`9929`                                                        | Resume, promote, verify, idle decisions and other operations waited for other workers' refresh without limit                                                           | Gate on unrelated workers (#896)                                                                                                                                                                            | Bound subagent waits with one deadline helper                    |

## Waits

All bounded waits use `shared/deadline.ts` (`withDeadline`, `settlesWithin`, `deadlineSignal`). On
expiry the caller gets a `DeadlineError` whose message says what is stuck and what to do.

| Site (this branch)                                                           | Wait                                                                  | Verdict                                                                                                                                                      |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `subagent/tui-native.ts` `operation()` refresh                               | Every operation behind the shared refresh                             | Bounded. Reads 0.5 s, others 10 s, then the last known state with a stale note                                                                               |
| `subagent/tui-native.ts` `operation()` descendant observation                | Reap and cancel observing all descendant workers                      | Bounded, 60 s                                                                                                                                                |
| `subagent/tui-native.ts` `launchSuccessor()`                                 | Resume behind an automatic reap of the attempt it continues           | Bounded by `successorReapWaitMs` (#911), now through the helper                                                                                              |
| `subagent/tui-native.ts` `boundedRefresh()`                                  | Managed Goal launch, Goal worker exit, descendant cancel              | Bounded, 10 s                                                                                                                                                |
| `subagent/tui-native.ts` `wait`, `wait_any`, `wait_all`, `wait_for_response` | Refresh inside wait loops                                             | Bounded per refresh. The loop keeps its own `wait_ms` or runs until the worker settles as asked                                                              |
| `subagent/tui-native.ts` reap failure path                                   | Refresh after a failed reap                                           | Bounded, 10 s. The reap failure is always passed on                                                                                                          |
| `subagent/tui-native.ts` reap wait                                           | The entire reap request, including observation, refresh and admission | Bounded by `reapWaitMs`. The reap goes on and a notice follows                                                                                               |
| `subagent/tui-native.ts` `serial()` for promote, reap start, inventory       | Entering the shared mutation queue                                    | Bounded, 10 s to start. If it can't start it never runs                                                                                                      |
| `subagent/tui-native.ts` cancel request                                      | Cancel socket call and Goal pause                                     | Bounded by `cancelTimeoutMs` through `deadlineSignal`                                                                                                        |
| `idle-context-warning/index.ts` `compactAndWait()`                           | Pi's compaction callbacks                                             | Bounded, 15 min, then a plain error                                                                                                                          |
| `subagent/tui-worker-client.ts` all socket calls                             | Worker IPC                                                            | Bounded through the helper by `timeoutMs`. Progress extends observation by at most six windows. Cleanup calls are serialized per socket                      |
| `subagent/tui-worker-tmux.ts` tmux commands                                  | Child processes                                                       | Already bounded by `TMUX_COMMAND_TIMEOUT_MS`                                                                                                                 |
| `subagent/tui-native.ts` `serial()` for refresh, launch, reap finish         | Work that already started or must finish to keep state consistent     | Keep. Each step inside is bounded. Cutting it short would leave records half written (data integrity)                                                        |
| `subagent/tui-native.ts` `shutdown()`                                        | Session shutdown waits for queues, reaps and retention                | Keep. Releasing the owner lock while a queued mutation can still run lets another process repeat it (no duplicate side effects). Each queued step is bounded |
| `workflows/delegated-goals.ts` registry lane                                 | Saved Goal mutations in order                                         | Keep. One serialized lane stops duplicate effects. Each executor call is bounded by its RPC timeout                                                          |
| `openai-accounts/accounts.ts` `owner.ready`                                  | Account owner start-up                                                | Keep. A request must not run before its account is active (approval/permission authority)                                                                    |
| `background-job/store.ts`, `background-job/watch.ts` file locks              | Job and watch store locks                                             | Keep. `flock` with its own wait limit protects the store on disk                                                                                             |
| `shared/quiet-state.ts` admission                                            | Wake admission                                                        | Retries on the usual poll. Since #910 a failure is shown once per cause and reaches the parent                                                               |

## Counts per family

Kept counts are the scan sites still in the code, from Appendix A. Cut counts include removed guard
conditions and sites from the tables above. A trimmed compound check kept some conditions.

| Kept family                                                      |    Kept | Concrete reason it stays                                                                                                                                                         |
| ---------------------------------------------------------------- | ------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worktree reap and completion refusals                            |      52 | Without it a reap or completion removes a checkout that still has uncommitted files, unpushed commits, another worker in it, or a path that now points at a different directory. |
| Worktree refusals outside the reap code                          |      11 | Without it a worktree is changed or removed while a worker or Goal still uses it, or after its Git registration is gone.                                                         |
| Pi Auto Draft bindings and receipts                              |      15 | Without it a Pi Auto Goal acts on another Draft's VM, resources or account, or clears a Draft whose resources may still run.                                                     |
| AgentSH, Permission Gate and command authority                   |      21 | Without it a command, log read or worker launch runs without the approval or sandbox the user configured.                                                                        |
| Account and route identity (after #910)                          |      54 | Without it a request goes out on an account, provider or credential the session did not choose, or a stale account service changes the selection.                                |
| Session ownership of workers, jobs and Goals                     |      59 | Without it one Pi session reads, steers or stops another session's worker, job or Goal.                                                                                          |
| A second worker, launch or resume while the first can still run  |      18 | Without it the same task runs in two worker processes at once, both editing the same checkout.                                                                                   |
| Request IDs and receipts                                         |      22 | Without it a retried request runs its prompt, tool or cleanup a second time, or a late reply is recorded for the wrong request.                                                  |
| A cancel or stop wins over a prompt in flight                    |       9 | Without it a prompt that was in flight when the user pressed Stop still starts a turn.                                                                                           |
| Reap or exit of a worker that is still working                   |       6 | Without it reap or exit kills a running turn and loses its unsaved work. Force reap exists for that.                                                                             |
| Answers bound to their question                                  |      12 | Without it an answer the human gave to one question is applied to a different or later question.                                                                                 |
| Acceptance criteria and outcome scope                            |       9 | Without it a worker's outcome is judged against criteria it was not given, or a second amendment overwrites the first.                                                           |
| Compare-and-swap of records on disk                              |       6 | Without it the manager overwrites or deletes a record or directory that another process changed or reused meanwhile.                                                             |
| Replies, manifests and processes that must belong to this worker |      32 | Without it a reply, manifest or PID that now belongs to a different worker or process is taken for this one, so the wrong process is signalled or the wrong record is updated.   |
| Goal launch policy confirmed at preflight                        |       6 | Without it a Goal starts with a backend, tool policy or budget other than the one the user confirmed.                                                                            |
| Out-of-date observations are dropped                             |       7 | Not a refusal to a caller. A late status read is ignored so it can't turn a stopped worker back into a running one.                                                              |
| Reap needs the worker's session and job list                     |      10 | Without it reap closes a worker whose background jobs it can't list, and those jobs keep running with nobody to stop or report them.                                             |
| One controller process per set of workers                        |      16 | Without it two Pi processes manage the same workers and both launch, observe or reap them.                                                                                       |
| Chat Goal calls bound to the Goal run they were made for         |       6 | Without it a wait, wake or control meant for a replaced Goal or an earlier run acts on the current one. A newer revision of the same run is no longer refused.                   |
| Human Forget of a legacy Goal                                    |       5 | Without it Forget deletes Goal records on the strength of a checklist the human did not see.                                                                                     |
| Passes on another component's own refusal or a gone resource     |      20 | Not a separate guard. It reports a refusal or a missing resource that another component already decided.                                                                         |
| A reap flag left by an earlier process                           |       1 | Reaps in this process now join. Only a reaping flag left on disk by another process reaches this. Without it two processes reap one group and race on its worktree cleanup.      |
| New watch during owner settlement                                |       1 | Without it the owner's settle step deletes the new watch right after it is created. There is no flight to wait for, the marker is on disk.                                       |
| Retained result checksum                                         |       1 | Without it a truncated or replaced result file is returned as the worker's result.                                                                                               |
| Comments, types and test helpers                                 |       5 | Not a guard. The pattern scan matched a comment, a type or a test helper.                                                                                                        |
| Input validation                                                 |       2 | Not a concurrency guard. It rejects a malformed request before anything runs.                                                                                                    |
| The Goal entry the request names is gone                         |       1 | The message is old. These fire only when the entry is missing. Without it the machine writes a launch failure into no entry.                                                     |
| **Total kept**                                                   | **407** |                                                                                                                                                                                  |

| Cut family                                                      |    Cut | Trimmed |
| --------------------------------------------------------------- | -----: | ------: |
| Revision and stale-view refusals                                |     17 |       0 |
| Gates and rechecks that waited on or re-read unrelated state    |      9 |       0 |
| Worktree branch switch and pushed-unmerged refusals             |      4 |       0 |
| Concurrency refusals, now join or wait                          |     16 |       0 |
| Identity and epoch rechecks after awaits                        |     16 |       5 |
| Silent catches that hid a stop                                  |      9 |       0 |
| Automatic-reap exclusions for checks, Goals and worktree policy |     11 |       3 |
| Separate one-second capability probe caps                       |      2 |       0 |
| Worktree-only conditions that retained finished workers         |      5 |       2 |
| **Total cut**                                                   | **89** |  **10** |

## Tests changed

| Test                                                                                                                            | Change                                                                                                                                     | Reason                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workflows/delegated-child.test.mjs` crash Resume                                                                               | Registry revision assertion deleted                                                                                                        | Only asserted the removed revision check for resume                                                                                                                            |
| `workflows/delegated-service.test.mjs` three stale edits                                                                        | Stale edits now apply, last writer wins                                                                                                    | Only asserted the removed edit conflict refusal                                                                                                                                |
| `workflows/delegated-service.test.mjs` review preview                                                                           | Old revision no longer refused                                                                                                             | Only asserted the removed read-only revision check                                                                                                                             |
| `background-job/readonly-descendants.test.mjs` ancestry race                                                                    | Mid-read ancestry change no longer fails                                                                                                   | Only asserted the removed before-and-after recheck                                                                                                                             |
| `tests/goal-progress-unification.mjs` two tests                                                                                 | Revision-only change no longer refuses                                                                                                     | Only asserted the removed chat Goal revision refusal                                                                                                                           |
| `workflows/delegated-goals.test.ts` "session, stale revision, idempotency…"                                                     | Stale edit assertion deleted                                                                                                               | Only asserted the removed revision check                                                                                                                                       |
| `workflows/delegated-limits.test.ts` two limits tests                                                                           | Stale limit edit now applies                                                                                                               | Only asserted the removed policy revision check                                                                                                                                |
| `workflows/goal-review.test.ts` review registration                                                                             | Stale registration assertion deleted                                                                                                       | Only asserted the removed revision check                                                                                                                                       |
| `workflows/saved-goal-tasks.test.ts` explicit removal                                                                           | Stale task edit assertion deleted                                                                                                          | Only asserted the removed revision check                                                                                                                                       |
| `workflows/goal-planning.test.ts` planning                                                                                      | Stale dependency assertion deleted                                                                                                         | Only asserted the removed revision check                                                                                                                                       |
| `shared/goal-runtime-policy.test.ts`, `shared/goal-admission-policy.test.ts`                                                    | Revision-only change is no longer stale                                                                                                    | Only asserted the removed chat Goal revision refusal                                                                                                                           |
| `tests/goal-presentation.mjs` lifecycle actions                                                                                 | Resume after a revision change now applies                                                                                                 | Only asserted the removed chat Goal revision refusal                                                                                                                           |
| `subagent/task-name-machine.test.ts`, `subagent/task-name-store.test.ts`                                                        | Stale rename assertions deleted                                                                                                            | Only asserted the removed rename revision check                                                                                                                                |
| `subagent/tui-native-observe.test.ts` hung Goal RPC                                                                             | Second cancel joins instead of rejecting                                                                                                   | Asserted the removed cancel refusal. The cancel result still holds                                                                                                             |
| `shared/deadline.test.ts`                                                                                                       | New                                                                                                                                        | Covers the shared deadline helper                                                                                                                                              |
| `shared/worktree-host-inspection-machine.test.ts` tree inventory                                                                | A switched branch is no longer a changed tree                                                                                              | Asserted the removed branch-switch refusal. The host now judges the checked-out commit                                                                                         |
| `shared/merged-worktree-reap-machine.test.ts`, `shared/worktree-reap.integration.test.mjs`                                      | New cases                                                                                                                                  | Switched to a pushed branch is removed, to an unpushed branch is kept, pushed but unmerged keeps its branch. Two of them fail on `main`                                        |
| `subagent/tui-native-observe.test.ts` automatic child reap (#803)                                                               | Controls on the reaping worker wait briefly, then fail. A second group reap joins                                                          | Asserted the removed refusals. The sibling stays controllable, as before                                                                                                       |
| `subagent/headless-foreground.test.ts` concurrent resumes                                                                       | The second resume waits for the first                                                                                                      | Asserted the removed refusal                                                                                                                                                   |
| `subagent/native-lifecycle-control-machine.test.ts`                                                                             | Two reap-control tests deleted                                                                                                             | The `operation` transition they tested is gone                                                                                                                                 |
| `subagent/native-rpc-machine.test.ts`, `subagent/native-rpc.test.ts`                                                            | A prompt behind a running control waits                                                                                                    | Asserted the removed busy refusal                                                                                                                                              |
| `subagent/initial-dispatch-recovery.test.ts` attempt recheck                                                                    | Deleted                                                                                                                                    | A child's attempt never changes. The test mutated it by hand                                                                                                                   |
| `subagent/acceptance-amendment-recovery.test.ts` successor attempt                                                              | Case deleted                                                                                                                               | Amending an old attempt only changes that attempt's record                                                                                                                     |
| `subagent/worktree-reap-manager.test.ts`, `subagent/native-reap-policy-machine.test.ts`                                         | Unrelated workers are not probed. Kept reports preserve every reason. Workspace-only refusal-policy tests deleted                          | Worktree deletion refusals no longer retain a finished worker. Non-worktree failures still notify and retain it                                                                |
| `subagent/goal-executor.test.ts` two child bindings                                                                             | Hand-mutated handle identity case deleted                                                                                                  | `handle.identity` is a plain property set once                                                                                                                                 |
| `workflows/delegated-service.test.mjs` saved checklist controls                                                                 | A busy owner now serializes the control                                                                                                    | Asserted the removed busy refusal                                                                                                                                              |
| `spec/lifecycle/` `reapControl`                                                                                                 | Action, state and two planted mutations deleted                                                                                            | The machine transition it modelled is gone. Three mutations in `mutations.json` that targeted it are gone too                                                                  |
| `subagent/tui-root-test-extension.ts` concurrent resumes                                                                        | The real-Pi fixture checks one successor and a queued follow-up                                                                            | Asserted the removed refusal. Both operations now finish in turn                                                                                                               |
| `subagent/group-retention.test.ts` reap deadline                                                                                | New case holds descendant observation beyond the reply deadline                                                                            | Reproduces #867 before the old cleanup-only timer starts                                                                                                                       |
| `subagent/merged-reap-manager.test.ts` reused worktree                                                                          | New launching-worker case covers clean and dirty reused trees. Live co-tenants retain the tree without refusing worker retirement          | The finished worker reaps. The reused checkout and live worker stay untouched                                                                                                  |
| `subagent/completion.test.ts`, `subagent/native-lifecycle-machine.test.ts`, `subagent/native-lifecycle-control-machine.test.ts` | Finished workers with recorded checks, Goals or cleanup reap automatically                                                                 | Asserted the removed automatic-reap exclusions. Waiting and live work stays protected                                                                                          |
| `subagent/merged-reap-manager.test.ts`, `subagent/goal-attempt-reap.test.ts`, `subagent/headless-foreground.test.ts` retention  | Plain and automatic reap keep dirty trees and retire the worker                                                                            | Covers clean and dirty reuse, unfinished work, active-manual and paused-auto Goal evidence. Lower deletion and force audit checks stay intact                                  |
| `shared/merged-worktree-reap.test.ts`, `shared/worktree-reap.integration.test.mjs` automatic unmerged retention                 | Automatic cleanup keeps pushed but unmerged worktrees and continues with independent merged trees                                          | Manual cleanup still removes a pushed checkout while keeping the branch                                                                                                        |
| `subagent/tui-worker-tmux-reap-policy.test.ts` historical checks                                                                | Automatic dead-worker cleanup keeps recorded verification evidence                                                                         | No new verification run or bypass is fabricated                                                                                                                                |
| `subagent/completion.test.ts` retained cleanup retry                                                                            | The record evicted by the request's own refresh is reattached before mutation                                                              | Reproduces #944. The paused-Goal test also covers later manual cleanup of a retained dirty tree                                                                                |
| `subagent/tui-descendants.test.ts` lock-free probes and unfinished work                                                         | Probe finished workers instead of already-known live workers. Check unfinished-worker eligibility after completion and descendant evidence | Preserves the scheduler, registry-lock and HEAD-recheck assertions. Avoids accidentally testing missing delivery or descendant proof instead of the removed worktree exclusion |
| `subagent/tui-worker-client-progress.test.ts` slow capability probe                                                             | New 2.2 s probe succeeds within an 8 s caller budget                                                                                       | Reproduces #934. Receipt classification and bounded progress tests stay intact                                                                                                 |

## Appendix A. Refusal sites by family

Every refusal site on this branch, grouped by family. The family's reason is the concrete bad
outcome it prevents.

### Worktree reap and completion refusals (52, keep)

Without it a reap or completion removes a checkout that still has uncommitted files, unpushed
commits, another worker in it, or a path that now points at a different directory.

| Site                                          | Message                                                              |
| --------------------------------------------- | -------------------------------------------------------------------- |
| `shared/merged-worktree-reap-machine.ts:224`  | refuse                                                               |
| `shared/merged-worktree-reap-machine.ts:227`  | refuse                                                               |
| `shared/merged-worktree-reap-machine.ts:247`  | refuse                                                               |
| `shared/merged-worktree-reap-machine.ts:252`  | refuse                                                               |
| `shared/merged-worktree-reap-machine.ts:266`  | refuse                                                               |
| `shared/merged-worktree-reap-machine.ts:278`  | refuse                                                               |
| `shared/merged-worktree-reap-machine.ts:291`  | refuse                                                               |
| `shared/merged-worktree-reap-machine.ts:305`  | refuse                                                               |
| `shared/merged-worktree-reap-machine.ts:318`  | refuse                                                               |
| `shared/worktree-completion-machine.ts:262`   | inspect                                                              |
| `shared/worktree-host-machine.ts:126`         | Owner mismatch                                                       |
| `shared/worktree-host-machine.ts:266`         | Worktree owner session changed or operation cancelled                |
| `shared/worktree-reap-machine.ts:158`         | if (blocked) return reject(blocked);                                 |
| `shared/worktree-reap-machine.ts:187`         | Branch identity or history changed since reap intent                 |
| `shared/worktree-reap-machine.ts:190`         | remove                                                               |
| `shared/worktree-reap-plan-machine.ts:160`    | Branch identity or history changed since reap intent                 |
| `shared/worktree-reap-plan-machine.ts:172`    | Ambiguous worktree attachment ownership. Refusing reap               |
| `shared/worktree-reap-plan-machine.ts:317`    | Stale-root reconciliation does not match the newer registry identity |
| `shared/worktree-reap-plan-machine.ts:319`    | Stale-root registry identity changed                                 |
| `shared/worktree-reap-plan-machine.ts:321`    | Stale-root worktree lifecycle is not released                        |
| `shared/worktree-reap-plan-machine.ts:324`    | Stale-root ownership cannot be verified                              |
| `shared/worktree-reap-plan-machine.ts:326`    | Stale-root activity or retention prevents reconciliation             |
| `shared/worktree-reap-plan-machine.ts:328`    | Stale-root checkout identity or contents prevent reconciliation      |
| `shared/worktree-reap-plan-machine.ts:330`    | Stale-root checkout or Git registration is present                   |
| `shared/worktree-reap.ts:241`                 | Stale-root registry identity changed before absence inspection       |
| `shared/worktree-reap.ts:245`                 | blocked                                                              |
| `shared/worktree-reap.ts:302`                 | blocked                                                              |
| `shared/worktree-reap.ts:307`                 | if (report().blocked.length) throw reportError(report());            |
| `shared/worktree-reap.ts:368`                 | Worktree cleanup was refused                                         |
| `shared/worktree-reap.ts:406`                 | Worktree cleanup was refused                                         |
| `shared/worktree-reap.ts:521`                 | if (report().blocked.length) throw reportError(report());            |
| `subagent/retained-worktree-audit.ts:169`     | Recorded repository no longer matches Git                            |
| `workflows/worktree/add-flow.ts:68`           | Worktree branch validation was refused.                              |
| `workflows/worktree/add-flow.ts:107`          | Worktree base selection was refused.                                 |
| `workflows/worktree/add-machine.ts:96`        | stale-main                                                           |
| `workflows/worktree/add-machine.ts:186`       | created-worktree-mismatch                                            |
| `workflows/worktree/command-machine.ts:122`   | waiting                                                              |
| `workflows/worktree/command-machine.ts:125`   | waiting                                                              |
| `workflows/worktree/command-runtime.ts:61`    | Worktree command session changed.                                    |
| `workflows/worktree/command.ts:106`           | Worktree command session changed                                     |
| `workflows/worktree/command.ts:349`           | The selected worktree path is stale. Use prune instead of remove.    |
| `workflows/worktree/command.ts:414`           | Worktree ${selected.path} is no longer registered.                   |
| `workflows/worktree/command.ts:521`           | Stale worktree metadata changed after confirmation. Run prune again. |
| `workflows/worktree/command.ts:532`           | Stale worktree metadata changed after confirmation. Run prune again. |
| `workflows/worktree/command.ts:611`           | observe-history                                                      |
| `workflows/worktree/command.ts:707`           | Detached worktree ${record.path} has no HEAD object. Refusing.       |
| `workflows/worktree/command.ts:734`           | Worktree ${selected.path} is no longer registered.                   |
| `workflows/worktree/completion.ts:48`         | Owner session changed                                                |
| `workflows/worktree/operation-machine.ts:210` | observe-history                                                      |
| `workflows/worktree/operation-machine.ts:232` | superseded                                                           |
| `workflows/worktree/operation-machine.ts:245` | unavailable                                                          |
| `workflows/worktree/operation-machine.ts:260` | removal-ineligible                                                   |

### Worktree refusals outside the reap code (11, keep)

Without it a worktree is changed or removed while a worker or Goal still uses it, or after its Git
registration is gone.

| Site                               | Message                                                        |
| ---------------------------------- | -------------------------------------------------------------- |
| `subagent/tui-native.ts:2071`      | Worker trusted automatic worktree policy mismatch              |
| `subagent/tui-native.ts:3736`      | Worktree ownership changed during activity observation         |
| `subagent/tui-native.ts:3786`      | Worktree ownership changed after activity observation          |
| `subagent/tui-native.ts:7665`      | Retained Goal integration worktree is no longer Git-backed     |
| `subagent/tui-worker-store.ts:834` | Retained worktree refusal evidence identity mismatch           |
| `workflows/goal/pr-tool.ts:137`    | Merged PR cleanup is no longer authorized by the recorded Goal |
| `workflows/goal/pr-tool.ts:227`    | Merged PR cleanup is no longer authorized by the recorded Goal |
| `workflows/service.ts:872`         | Worktree is no longer available in this session's repositories |
| `workflows/service.ts:1484`        | Pi or Goal became active. Worktree mutation refused            |
| `workflows/service.ts:1509`        | Worktree is no longer registered                               |
| `workflows/service.ts:1939`        | Worktree is no longer available                                |

### Pi Auto Draft bindings and receipts (15, keep)

Without it a Pi Auto Goal acts on another Draft's VM, resources or account, or clears a Draft whose
resources may still run.

| Site                                              | Message                                                                |
| ------------------------------------------------- | ---------------------------------------------------------------------- |
| `subagent/pi-auto-account-routing.ts:28`          | Incomplete inherited account routing; request blocked.                 |
| `subagent/pi-auto-account-routing.ts:30`          | Original host account directory is unavailable; request blocked.       |
| `subagent/pi-auto-account-routing.ts:55`          | Incomplete inherited account routing; request blocked.                 |
| `subagent/pi-auto-account-routing.ts:60`          | Inherited account provider is unsupported; request blocked.            |
| `subagent/pi-auto-account-routing.ts:66`          | Inherited account store is unavailable; request blocked.               |
| `subagent/pi-auto-account-routing.ts:69`          | Inherited account is unavailable; request blocked.                     |
| `subagent/pi-auto-goal-backend.ts:381`            | The Pi Auto resource journal belongs to a different Draft              |
| `subagent/pi-auto-goal-receipt.ts:188`            | Pi Auto Draft seal receipt is missing, failed, or stale                |
| `subagent/pi-auto-goal-receipt.ts:335`            | Pi Auto failed-bootstrap stop receipt is missing, incomplete, or stale |
| `subagent/pi-auto-goal-receipt.ts:447`            | Pi Auto Draft status is missing, failed, or stale                      |
| `subagent/pi-auto-goal-worker.ts:72`              | Pi Auto Goal worker backend identity mismatch                          |
| `subagent/pi-auto-host-account-enforcement.ts:76` | Original host account store path is unavailable; request blocked.      |
| `subagent/pi-auto-host-account-enforcement.ts:87` | Incomplete inherited account routing; request blocked.                 |
| `subagent/pi-auto-host-account-enforcement.ts:90` | Inherited account routing is unavailable; request blocked.             |
| `subagent/tui-worker-tmux.ts:989`                 | Unfinalized Pi Auto Draft baseline changed; refusing Resume            |

### AgentSH, Permission Gate and command authority (21, keep)

Without it a command, log read or worker launch runs without the approval or sandbox the user
configured.

| Site                                        | Message                                                                      |
| ------------------------------------------- | ---------------------------------------------------------------------------- |
| `background-job/execution-adoption.mjs:190` | unexpected process approval refusal                                          |
| `background-job/execution-adoption.mjs:191` | process approval refused                                                     |
| `background-job/execution-adoption.mjs:326` | unexpected pane approval refusal                                             |
| `background-job/execution-adoption.mjs:327` | pane approval refused                                                        |
| `background-job/index.ts:245`               | The AgentSH supervisor API is unavailable. Refusing to read logs on the host |
| `background-job/index.ts:254`               | Reading logs needs an active AgentSH REST supervisor. Refusing host reads    |
| `background-job/index.ts:267`               | The AgentSH supervisor session is unknown. Refusing to read logs             |
| `background-job/index.ts:373`               | The AgentSH supervisor API is unavailable. Refusing background start         |
| `background-job/index.ts:395`               | The AgentSH supervisor session is unknown. Refusing background start         |
| `background-job/index.ts:418`               | Permission Gate command authority is inactive. Refusing background start     |
| `background-job/supervised-read.mjs:243`    | Invalid supervisor transport authentication                                  |
| `shared/session-routing-machine.ts:314`     | Bound AgentSH helper has no shared agent directory. Refusing fallback        |
| `subagent/acceptance.ts:480`                | Live supervisor attestation unavailable or evidence mismatched               |
| `subagent/headless-foreground.ts:2014`      | Parent AgentSH authority is not active. Refusing headless worker launch      |
| `subagent/headless-launch-machine.ts:152`   | Parent authority is not active. Refusing headless launch                     |
| `subagent/index.ts:5700`                    | Conflicting command authorities. Native worker launch refused                |
| `subagent/index.ts:5763`                    | Headless foreground runtime unavailable. Refusing tmux fallback              |
| `subagent/task-name-machine.ts:73`          | Stale canonical task name authority                                          |
| `subagent/task-name-store.ts:141`           | Stale canonical task name authority                                          |
| `subagent/tui-native.ts:7020`               | Parent authority is not active. Refusing native TUI launch                   |
| `subagent/tui-worker-tmux.ts:580`           | Missing or mismatched trusted TUI worker launcher. Native fallback disabled  |

### Account and route identity (after #910) (54, keep)

Without it a request goes out on an account, provider or credential the session did not choose, or a
stale account service changes the selection.

| Site                                            | Message                                                                       |
| ----------------------------------------------- | ----------------------------------------------------------------------------- |
| `openai-accounts/accounts.ts:162`               | Inherited request provider changed after routing. Request blocked.            |
| `openai-accounts/accounts.ts:178`               | Inherited request provider changed before dispatch. Request blocked.          |
| `openai-accounts/accounts.ts:375`               | stale-service                                                                 |
| `openai-accounts/accounts.ts:378`               | stale-session                                                                 |
| `openai-accounts/accounts.ts:381`               | stale-session                                                                 |
| `openai-accounts/accounts.ts:392`               | stale-service                                                                 |
| `openai-accounts/accounts.ts:395`               | stale-session                                                                 |
| `openai-accounts/accounts.ts:397`               | stale-session                                                                 |
| `openai-accounts/accounts.ts:432`               | Sign-in for this Pi account is already in progress.                           |
| `openai-accounts/accounts.ts:467`               | That Pi account no longer exists.                                             |
| `openai-accounts/accounts.ts:486`               | That Pi account no longer exists.                                             |
| `openai-accounts/accounts.ts:505`               | That Pi account no longer exists.                                             |
| `openai-accounts/accounts.ts:579`               | stale-service                                                                 |
| `openai-accounts/accounts.ts:589`               | stale-session                                                                 |
| `openai-accounts/accounts.ts:640`               | stale-service                                                                 |
| `openai-accounts/accounts.ts:650`               | stale-session                                                                 |
| `openai-accounts/accounts.ts:660`               | request-id-conflict                                                           |
| `openai-accounts/accounts.ts:670`               | request-id-conflict                                                           |
| `openai-accounts/accounts.ts:728`               | stale-session                                                                 |
| `openai-accounts/accounts.ts:999`               | Invalid branch inheritance mode. Refusing fallback.                           |
| `openai-accounts/accounts.ts:1123`              | Conflicting persisted parent session identities. Refusing fallback.           |
| `openai-accounts/accounts.ts:1139`              | Invalid persisted parent session routing identity. Refusing fallback.         |
| `openai-accounts/accounts.ts:1186`              | Accounts routing owner is stale. Request blocked.                             |
| `openai-accounts/accounts.ts:1193`              | Accounts routing owner is stale. Request blocked.                             |
| `openai-accounts/accounts.ts:1199`              | Inherited physical role model is unavailable. Request blocked.                |
| `openai-accounts/accounts.ts:1216`              | Helper account session changed. Request blocked.                              |
| `openai-accounts/accounts.ts:1223`              | Inherited account activation failed. Request blocked.                         |
| `openai-accounts/accounts.ts:1225`              | Inherited account provider is unsupported. Request blocked.                   |
| `openai-accounts/accounts.ts:1425`              | Session routing unavailable. Request blocked.                                 |
| `openai-accounts/accounts.ts:1477`              | OpenAI Codex account session is stale. Request blocked.                       |
| `openai-accounts/accounts.ts:1509`              | OpenAI Codex account session changed. Request blocked.                        |
| `openai-accounts/accounts.ts:1516`              | OpenAI Codex account authentication failed. Request blocked.                  |
| `openai-accounts/accounts.ts:1522`              | OpenAI Codex account selection changed. Request blocked.                      |
| `openai-accounts/accounts.ts:1532`              | OpenAI Codex model is unavailable. Request blocked.                           |
| `openai-accounts/accounts.ts:1577`              | OpenAI Codex selected account changed. Request blocked.                       |
| `openai-accounts/accounts.ts:1637`              | OpenAI Codex request payload validation failed. Request blocked.              |
| `openai-accounts/accounts.ts:2794`              | if (!isStaleContextError(error)) throw error;                                 |
| `openai-accounts/model-auth-verification.ts:23` | Pi could not verify the runtime ${provider.displayName} model authentication. |
| `openai-accounts/model-auth-verification.ts:40` | OpenAI Codex account authentication requires the official ChatGPT origin.     |
| `openai-accounts/model-auth-verification.ts:69` | ${provider.displayName} has a conflicting authentication header. Remove the   |
| `openai-accounts/runtime-auth.ts:170`           | ${this.provider.displayName} account                                          |
| `openai-accounts/runtime-auth.ts:220`           | ${this.provider.displayName} account                                          |
| `openai-accounts/runtime-auth.ts:692`           | Pi did not apply the runtime ${this.provider.displayName} endpoint.           |
| `openai-accounts/runtime-auth.ts:707`           | Pi did not apply the runtime ${this.provider.displayName} headers.            |
| `openai-accounts/runtime-auth.ts:712`           | Pi did not remove the runtime ${this.provider.displayName} header.            |
| `openai-accounts/session-follower.ts:20`        | Inherited physical role model is unavailable. Request blocked                 |
| `shared/session-routing-machine.ts:318`         | Incomplete inherited session routing identity. Refusing fallback              |
| `shared/session-routing-machine.ts:362`         | Session routing is not ready. Refusing an unbound helper launch               |
| `shared/session-routing-machine.ts:382`         | Session routing is unavailable. Refusing provider fallback                    |
| `shared/session-routing-machine.ts:471`         | stale-service                                                                 |
| `shared/session-routing-machine.ts:479`         | stale-session                                                                 |
| `shared/session-routing-machine.ts:481`         | stale-service                                                                 |
| `shared/session-routing-machine.ts:483`         | stale-selection                                                               |
| `shared/session-routing.ts:399`                 | Session routing descriptor changed or disappeared. Request blocked.           |

### Session ownership of workers, jobs and Goals (59, keep)

Without it one Pi session reads, steers or stops another session's worker, job or Goal.

| Site                                                | Message                                                                |
| --------------------------------------------------- | ---------------------------------------------------------------------- |
| `background-job/completion-delivery-machine.mjs:69` | session is not current                                                 |
| `background-job/completion-manager-machine.mjs:50`  | owner changed                                                          |
| `background-job/completion-manager-machine.mjs:54`  | owner changed                                                          |
| `background-job/execution-adoption.mjs:435`         | Pane owner changed during adoption. Retry the adoption.                |
| `background-job/execution-adoption.mjs:489`         | Pane belongs to another task in this session                           |
| `background-job/execution-adoption.mjs:504`         | Pane owner changed during adoption. Retry the adoption.                |
| `background-job/external-pane.ts:202`               | Tmux server belongs to another user                                    |
| `background-job/index.ts:755`                       | Background job ${record.metadata.id} belongs to a different Pi session |
| `background-job/index.ts:1121`                      | Read-only jobs service is stale or unavailable                         |
| `background-job/index.ts:1247`                      | Background job belongs to another owner                                |
| `background-job/index.ts:1250`                      | Background job belongs to another owner                                |
| `background-job/manager.ts:1673`                    | Read-only job belongs to another owner                                 |
| `background-job/manager.ts:1690`                    | Job progress ownership changed                                         |
| `subagent/background-machine.ts:855`                | Legacy subagent belongs to another Pi session                          |
| `subagent/goal-rpc.ts:73`                           | Stale goal worker runtime                                              |
| `subagent/guidance-machine.ts:54`                   | Stale or foreign guidance identity                                     |
| `subagent/guidance-machine.ts:69`                   | Stale or foreign guidance identity                                     |
| `subagent/guidance-worker.ts:48`                    | Stale or foreign guidance binding                                      |
| `subagent/guidance-worker.ts:76`                    | Stale or foreign guidance worker service                               |
| `subagent/guidance-worker.ts:120`                   | Stale or foreign guidance worker service                               |
| `subagent/guidance.ts:592`                          | Stale or foreign guidance owner/worker scope                           |
| `subagent/guidance.ts:713`                          | Stale or foreign guidance identity                                     |
| `subagent/headless-foreground.ts:3841`              | Session source belongs to another Pi session                           |
| `subagent/headless-foreground.ts:4490`              | Subagent belongs to a different Pi session                             |
| `subagent/headless-foreground.ts:4510`              | Subagent belongs to a different Pi session                             |
| `subagent/headless-foreground.ts:4540`              | Subagent belongs to a different Pi session                             |
| `subagent/headless-owner-machine.ts:58`             | Headless manager already owns another session                          |
| `subagent/index.ts:4237`                            | Read-only subagents service is stale or unavailable                    |
| `subagent/index.ts:4334`                            | Conversation belongs to another Pi session                             |
| `subagent/index.ts:5530`                            | Background subagent ${id} belongs to a different Pi session            |
| `subagent/native-task-machine.ts:53`                | Task belongs to another parent session or has invalid state            |
| `subagent/pi-auto-goal-backend.ts:790`              | Managed Goal owner context changed                                     |
| `subagent/pi-auto-goal-backend.ts:938`              | Managed Goal owner context changed                                     |
| `subagent/tui-native.ts:2080`                       | Subagent belongs to a different Pi session                             |
| `subagent/tui-native.ts:2091`                       | Subagent belongs to a different Pi session                             |
| `subagent/tui-native.ts:4519`                       | Saved worker stop proof belongs to a different child attempt           |
| `subagent/tui-native.ts:7327`                       | Managed Goal owner context changed                                     |
| `subagent/tui-native.ts:7362`                       | Managed Goal owner context changed                                     |
| `subagent/tui-native.ts:8546`                       | Independent source belongs to another session                          |
| `subagent/tui-native.ts:8619`                       | Session source belongs to another Pi session                           |
| `subagent/tui-native.ts:8690`                       | Conversation belongs to another Pi session                             |
| `subagent/tui-native.ts:9328`                       | Subagent inventory session changed                                     |
| `subagent/tui-native.ts:9936`                       | Subagent belongs to a different Pi session                             |
| `subagent/tui-worker-client.ts:38`                  | Cleanup request ID belongs to another operation                        |
| `subagent/tui-worker-tmux.ts:1195`                  | Refusing foreign group window                                          |
| `subagent/worker-interactions-machine.ts:60`        | Interaction belongs to a different worker attempt                      |
| `workflows/delegated-child-machine.ts:138`          | Stale child goal service                                               |
| `workflows/delegated-child-machine.ts:140`          | ownership                                                              |
| `workflows/delegated-child-machine.ts:304`          | foreign-binding                                                        |
| `workflows/delegated-child-machine.ts:325`          | foreign-policy                                                         |
| `workflows/delegated-child-machine.ts:334`          | foreign-metadata                                                       |
| `workflows/delegated-goal-machine.ts:179`           | Stale delegated goal session                                           |
| `workflows/delegated-goals.ts:523`                  | Stale delegated goal session                                           |
| `workflows/delegated-goals.ts:647`                  | Stale legacy Forget owner                                              |
| `workflows/delegated-goals.ts:692`                  | Stale legacy Forget owner                                              |
| `workflows/goal-review-worker.ts:256`               | Question attachment belongs to another goal, question or attempt       |
| `workflows/goal-review.ts:84`                       | Review reference belongs to another goal or attempt                    |
| `workflows/service.ts:1684`                         | Stale workflow identity                                                |
| `workflows/service.ts:2099`                         | Saved-Goal owner session/workspace changed                             |

### A second worker, launch or resume while the first can still run (18, keep)

Without it the same task runs in two worker processes at once, both editing the same checkout.

| Site                                       | Message                                                          |
| ------------------------------------------ | ---------------------------------------------------------------- |
| `subagent/goal-executor.ts:308`            | Goal already has a child                                         |
| `subagent/headless-foreground.ts:2635`     | Launch effect is undecided. Resume is refused                    |
| `subagent/headless-foreground.ts:3554`     | Runtime death is unverified. Reap is refused                     |
| `subagent/headless-foreground.ts:5043`     | Launch effect is undecided. Resume is refused                    |
| `subagent/headless-foreground.ts:5075`     | Actual Pi process death is unverified. Refusing duplicate resume |
| `subagent/headless-foreground.ts:5096`     | Prior worker endpoint is still live. New attempt refused         |
| `subagent/headless-launch-machine.ts:288`  | launch cannot fail in this epoch                                 |
| `subagent/launch-record-machine.ts:95`     | Launch cannot fail in this epoch                                 |
| `subagent/native-task-machine.ts:58`       | Task attempt ownership changed                                   |
| `subagent/native-task-machine.ts:89`       | Native task attempt ownership changed                            |
| `subagent/native-task-machine.ts:96`       | Previous child process is still alive. Resume refused            |
| `subagent/native-task-machine.ts:117`      | Native task child stop cannot be verified                        |
| `subagent/tui-native.ts:5123`              | throw new Error(this.successorRefusal(owner, c));                |
| `subagent/tui-native.ts:10678`             | Launch effect is undecided. Resume is refused                    |
| `subagent/tui-native.ts:10685`             | Prior worker endpoint is still live. New attempt refused         |
| `subagent/tui-native.ts:10694`             | Prior worker process is still live. New attempt refused          |
| `workflows/delegated-child-machine.ts:311` | existing-goal                                                    |
| `workflows/delegated-goal-machine.ts:599`  | Child task ownership or attempt changed                          |

### Request IDs and receipts (22, keep)

Without it a retried request runs its prompt, tool or cleanup a second time, or a late reply is
recorded for the wrong request.

| Site                                                   | Message                                                     |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| `background-job/completion-delivery-machine.mjs:94`    | poll is not current                                         |
| `background-job/completion-delivery-machine.mjs:100`   | poll already running                                        |
| `background-job/completion-delivery-machine.mjs:115`   | stale poll completion                                       |
| `background-job/completion-delivery-machine.mjs:127`   | stale expiry completion                                     |
| `subagent/acceptance-amendment-recovery-machine.ts:65` | retain-pending                                              |
| `subagent/goal-parent-notification-machine.ts:67`      | disposed                                                    |
| `subagent/goal-parent-notification-machine.ts:380`     | stale-receipt                                               |
| `subagent/goal-parent-notification-machine.ts:401`     | stale-offer                                                 |
| `subagent/guidance-machine.ts:95`                      | Conflicting or duplicate guidance answer                    |
| `subagent/headless-foreground.ts:3730`                 | Headless cleanup receipt identity is invalid. Refusing reap |
| `subagent/tui-native.ts:10754`                         | Worker cancellation or stop superseded resume compaction    |
| `subagent/tui-worker-server.ts:2187`                   | Operator receipt was pruned. Refusing replay                |
| `subagent/tui-worker-tmux.ts:2181`                     | Child job cleanup receipt identity mismatch. Refusing reap  |
| `subagent/worker-turn-machine.ts:512`                  | Cleanup request generation is stale or out of order         |
| `subagent/worker-turn-machine.ts:514`                  | Request receipt was pruned. Refusing replay                 |
| `subagent/worker-turn-machine.ts:742`                  | Verification receipt changed                                |
| `workflows/delegated-goal-machine.ts:186`              | Request ID conflict                                         |
| `workflows/goal-questions-machine.ts:188`              | Question request ID conflict                                |
| `workflows/goal-review-registration-machine.ts:59`     | Reference request ID conflict                               |
| `workflows/goal-review-registration-machine.ts:61`     | Reference receipt no longer retained                        |
| `workflows/goal/managed-run-machine.ts:78`             | SUPERSEDED                                                  |
| `workflows/service.ts:1755`                            | Request ID conflict                                         |

### A cancel or stop wins over a prompt in flight (9, keep)

Without it a prompt that was in flight when the user pressed Stop still starts a turn.

| Site                                              | Message                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------ |
| `subagent/tui-native.ts:10619`                    | Worker cancellation or stop superseded the prompt                        |
| `subagent/tui-native.ts:10727`                    | Worker cancellation or stop superseded the prompt                        |
| `subagent/tui-native.ts:10771`                    | if (signal?.aborted \|\| this.cancellationSuperseded(c)) throw error;    |
| `subagent/tui-native.ts:10796`                    | Worker cancellation or stop superseded the prompt                        |
| `subagent/verification-projection-machine.ts:136` | Superseded observation                                                   |
| `subagent/worker-interactions-machine.ts:126`     | Idle decision aborted                                                    |
| `workflows/goal/lifecycle.ts:579`                 | Blocked stale /goal tool call after the goal stopped or was interrupted. |
| `workflows/goal/managed-run-machine.ts:118`       | managed Goal superseded by another Goal                                  |
| `workflows/goal/workflow-mutex-machine.ts:75`     | superseded                                                               |

### Reap or exit of a worker that is still working (6, keep)

Without it reap or exit kills a running turn and loses its unsaved work. Force reap exists for that.

| Site                                               | Message                                                        |
| -------------------------------------------------- | -------------------------------------------------------------- |
| `background-job/completion-manager-machine.mjs:64` | still cancelling                                               |
| `background-job/external-pane.ts:371`              | Pane is still running. Cancel it before reap                   |
| `background-job/manager.ts:2551`                   | Background job ${id} command is still running. Cancel it first |
| `subagent/tui-worker-tmux.ts:2362`                 | Worker is active. Refusing reap                                |
| `subagent/worker-turn-machine.ts:1050`             | Idle-only cancellation refused while worker needs attention    |
| `subagent/worker-turn-machine.ts:1077`             | Exit refused while the worker is busy                          |

### Answers bound to their question (12, keep)

Without it an answer the human gave to one question is applied to a different or later question.

| Site                                          | Message                                                                |
| --------------------------------------------- | ---------------------------------------------------------------------- |
| `subagent/guidance-machine.ts:104`            | Stale revision or unavailable guidance waiter                          |
| `subagent/guidance.ts:335`                    | Coordinator guidance owner identity is unknown. Refusing to replace it |
| `subagent/guidance.ts:842`                    | Human questionnaire request belongs to a stale coordinator runtime     |
| `subagent/guidance.ts:849`                    | Human questionnaire request has a stale revision                       |
| `subagent/permission-relay-machine.ts:78`     | cwd-mismatch                                                           |
| `subagent/permission-relay-machine.ts:99`     | stale-response                                                         |
| `subagent/worker-interactions-machine.ts:87`  | Interaction has no live waiter                                         |
| `subagent/worker-interactions-machine.ts:131` | Idle decision request is no longer pending                             |
| `workflows/delegated-goal-transitions.ts:515` | Question review reference ownership changed                            |
| `workflows/goal-questions-machine.ts:184`     | Stale goal question reply                                              |
| `workflows/goal-review.ts:379`                | Question attachment ownership or revision changed                      |
| `workflows/goal-story-machine.ts:139`         | Goal question revision conflict                                        |

### Acceptance criteria and outcome scope (9, keep)

Without it a worker's outcome is judged against criteria it was not given, or a second amendment
overwrites the first.

| Site                                  | Message                                                   |
| ------------------------------------- | --------------------------------------------------------- |
| `subagent/tui-worker-server.ts:1222`  | , applied.reason ??                                       |
| `subagent/tui-worker-server.ts:1381`  | Acceptance scope revision changed                         |
| `subagent/tui-worker-server.ts:1417`  | , amended.reason ??                                       |
| `subagent/tui-worker-store.ts:239`    | Invalid acceptance revision                               |
| `subagent/tui-worker-store.ts:593`    | Invalid worker outcome scope revision                     |
| `subagent/tui-worker-store.ts:611`    | Worker acceptance audit identity or revision changed      |
| `subagent/worker-turn-machine.ts:521` | Acceptance scope is unavailable                           |
| `subagent/worker-turn-machine.ts:541` | Acceptance amendment intent does not match retained scope |
| `subagent/worker-turn-machine.ts:901` | Acceptance scope revision changed                         |

### Compare-and-swap of records on disk (6, keep)

Without it the manager overwrites or deletes a record or directory that another process changed or
reused meanwhile.

| Site                               | Message                                                  |
| ---------------------------------- | -------------------------------------------------------- |
| `background-job/store.ts:1120`     | job removal intent ID mismatch                           |
| `background-job/watch.ts:513`      | Watch runner ownership changed during cleanup recovery   |
| `subagent/tui-native.ts:1328`      | Group identity changed on disk. Refusing to overwrite it |
| `subagent/tui-native.ts:2887`      | Retained worker deletion has conflicting directories     |
| `subagent/tui-native.ts:3243`      | Retained worker directory identity mismatch              |
| `subagent/tui-worker-store.ts:477` | Owner-loss cleanup request identity changed              |

### Replies, manifests and processes that must belong to this worker (32, keep)

Without it a reply, manifest or PID that now belongs to a different worker or process is taken for
this one, so the wrong process is signalled or the wrong record is updated.

| Site                                   | Message                                                                     |
| -------------------------------------- | --------------------------------------------------------------------------- |
| `background-job/index.ts:1331`         | Verification worker/dispatch identity mismatch                              |
| `background-job/index.ts:1360`         | Verification job metadata/owner mismatch                                    |
| `subagent/background-machine.ts:512`   | Discovery record identity mismatch                                          |
| `subagent/background-machine.ts:1185`  | child identity mismatch                                                     |
| `subagent/background-machine.ts:1361`  | claim identity mismatch                                                     |
| `subagent/goal-executor.ts:205`        | Stale dedicated goal child binding                                          |
| `subagent/goal-rpc.ts:80`              | Stale goal worker identity                                                  |
| `subagent/goal-worker.ts:113`          | Dedicated goal worker launch identity mismatch                              |
| `subagent/headless-foreground.ts:936`  | Stale foreground worker epoch                                               |
| `subagent/headless-foreground.ts:3396` | Foreground task session or epoch is stale                                   |
| `subagent/index.ts:4190`               | Worker cleanup self identity mismatch                                       |
| `subagent/live-conversation.ts:152`    | Live event cursor mismatch                                                  |
| `subagent/native-owner-lease.ts:139`   | Native owner lock identity mismatch                                         |
| `subagent/tui-native.ts:2065`          | Worker identity mismatch                                                    |
| `subagent/tui-native.ts:2067`          | Worker launch-time checkout identity mismatch                               |
| `subagent/tui-native.ts:2069`          | Worker trusted reap policy mismatch                                         |
| `subagent/tui-native.ts:2210`          | Subagent ancestry identity mismatch                                         |
| `subagent/tui-native.ts:3445`          | Descendant owner resumed during reap. Refusing stale cleanup                |
| `subagent/tui-native.ts:4066`          | Descendant ownership changed before reap                                    |
| `subagent/tui-native.ts:4378`          | Worker artifact identity mismatch                                           |
| `subagent/tui-native.ts:4673`          | Reap tombstone identity mismatch                                            |
| `subagent/tui-native.ts:4720`          | Worker status identity mismatch                                             |
| `subagent/tui-native.ts:9694`          | Descendant target identity mismatch                                         |
| `subagent/tui-root-reload.ts:78`       | throw new RootReloadError(reason, { phase, request, events, epoch }, pane); |
| `subagent/tui-worker-client.ts:429`    | Mismatched worker response                                                  |
| `subagent/tui-worker-tmux.ts:723`      | Worker pane nonce changed.                                                  |
| `subagent/tui-worker-tmux.ts:803`      | Tmux server identity changed                                                |
| `subagent/tui-worker-tmux.ts:1492`     | Cannot rename stale worker placement                                        |
| `subagent/tui-worker-tmux.ts:1745`     | Worker process boot identity changed. Refusing to signal the recorded PID.  |
| `subagent/tui-worker-tmux.ts:1766`     | Worker pane identity changed. Refusing to signal another process.           |
| `subagent/tui-worker-tmux.ts:1785`     | Worker process group identity changed. Refusing to signal it.               |
| `subagent/tui-worker-tmux.ts:2142`     | Reap tombstone identity mismatch                                            |

### Goal launch policy confirmed at preflight (6, keep)

Without it a Goal starts with a backend, tool policy or budget other than the one the user
confirmed.

| Site                                          | Message                                             |
| --------------------------------------------- | --------------------------------------------------- |
| `subagent/goal-executor.ts:319`               | Goal launch preflight is missing or stale           |
| `subagent/goal-worker.ts:239`                 | Dedicated child identity or policy revision changed |
| `subagent/index.ts:4039`                      | Goal launch preflight result is stale               |
| `workflows/delegated-goal-control.ts:114`     | Dedicated child execution preflight refused         |
| `workflows/delegated-goal-transitions.ts:492` | Invalid goal policy revision                        |
| `workflows/goal/runtime.ts:1510`              | Goal identity or policy revision changed            |

### Out-of-date observations are dropped (7, keep)

Not a refusal to a caller. A late status read is ignored so it can't turn a stopped worker back into
a running one.

| Site                                          | Message           |
| --------------------------------------------- | ----------------- |
| `subagent/background-machine.ts:994`          | stale snapshot    |
| `subagent/background-machine.ts:1003`         | adoption-timeout  |
| `subagent/headless-child-machine.ts:238`      | stale-observation |
| `subagent/headless-concurrency-machine.ts:67` | stale-observation |
| `subagent/model-inactivity-machine.ts:13`     | stopped           |
| `subagent/model-inactivity-machine.ts:39`     | stale-timer       |
| `subagent/worker-turn-machine.ts:640`         | unavailable       |

### Reap needs the worker's session and job list (10, keep)

Without it reap closes a worker whose background jobs it can't list, and those jobs keep running
with nobody to stop or report them.

| Site                              | Message                                              |
| --------------------------------- | ---------------------------------------------------- |
| `subagent/tui-worker-tmux.ts:294` | Worker session identity unavailable. Refusing reap.  |
| `subagent/tui-worker-tmux.ts:296` | Worker session is unavailable. Refusing reap.        |
| `subagent/tui-worker-tmux.ts:300` | Worker session identity unavailable. Refusing reap.  |
| `subagent/tui-worker-tmux.ts:308` | Worker session identity is malformed. Refusing reap. |
| `subagent/tui-worker-tmux.ts:312` | Worker session identity unavailable. Refusing reap.  |
| `subagent/tui-worker-tmux.ts:330` | Worker job inventory is unavailable. Refusing reap.  |
| `subagent/tui-worker-tmux.ts:335` | Worker job inventory is unavailable. Refusing reap.  |
| `subagent/tui-worker-tmux.ts:337` | Worker job inventory is unknown. Refusing reap.      |
| `subagent/tui-worker-tmux.ts:347` | Worker job inventory is unknown. Refusing reap.      |
| `subagent/tui-worker-tmux.ts:354` | Worker job inventory is unavailable. Refusing reap.  |

### One controller process per set of workers (16, keep)

Without it two Pi processes manage the same workers and both launch, observe or reap them.

| Site                                               | Message                                                       |
| -------------------------------------------------- | ------------------------------------------------------------- |
| `background-job/supervised-read.mjs:302`           | if (refusal) return reject(refusal);                          |
| `subagent/control.ts:124`                          | native subagent child already has a control owner: ${childId} |
| `subagent/native-owner-lease.ts:75`                | unowned                                                       |
| `subagent/native-owner-lease.ts:93`                | ) return reject(                                              |
| `subagent/native-owner-lease.ts:99`                | Native owner lease changed                                    |
| `subagent/native-owner-lease.ts:130`               | Legacy or unsafe native owner lock. Refusing takeover         |
| `subagent/native-owner-lease.ts:134`               | Native owner lock is ambiguous. Refusing takeover             |
| `subagent/verification-machine.ts:544`             | Verification job cleanup refused                              |
| `workflows/delegated-goal-machine.ts:683`          | Goal identity or revision changed                             |
| `workflows/delegated-goal-machine.ts:694`          | Goal identity or revision changed                             |
| `workflows/goal-review-registration-machine.ts:55` | ) return reject(                                              |
| `workflows/goal/goal-wait-machine.ts:130`          | goal_id_mismatch                                              |
| `workflows/goal/goal-wait-machine.ts:154`          | goal_id_mismatch                                              |
| `workflows/goal/tools.ts:447`                      | stale_goal                                                    |
| `workflows/goal/workflow-mutex-machine.ts:64`      | session-mismatch                                              |
| `workflows/goal/workflow-mutex-machine.ts:96`      | session-mismatch                                              |

### Chat Goal calls bound to the Goal run they were made for (6, keep)

Without it a wait, wake or control meant for a replaced Goal or an earlier run acts on the current
one. A newer revision of the same run is no longer refused.

| Site                                      | Message                                 |
| ----------------------------------------- | --------------------------------------- |
| `workflows/goal/goal-wait-machine.ts:122` | stale_goal                              |
| `workflows/goal/goal-wait-machine.ts:204` | activation_mismatch                     |
| `workflows/goal/goal-wait-machine.ts:219` | activation_mismatch                     |
| `workflows/goal/goal-wait-machine.ts:231` | continuation_mismatch                   |
| `workflows/goal/model-control.ts:289`     | Goal ${action} rejected: ${stale}       |
| `workflows/goal/tools.ts:451`             | active Goal no longer owns its workflow |

### Human Forget of a legacy Goal (5, keep)

Without it Forget deletes Goal records on the strength of a checklist the human did not see.

| Site                                 | Message                                                               |
| ------------------------------------ | --------------------------------------------------------------------- |
| `workflows/delegated-goals.ts:705`   | Legacy Goal identity or revision changed                              |
| `workflows/delegated-goals.ts:716`   | Legacy Goal forget preview is stale                                   |
| `workflows/human-goal-forget.ts:143` | Legacy Goal confirmation has an invalid owner or revision             |
| `workflows/human-goal-forget.ts:260` | Human legacy Forget confirmation is stale, mismatched or already used |
| `workflows/service.ts:2018`          | Legacy recovery owner or UI context changed                           |

### Passes on another component's own refusal or a gone resource (20, keep)

Not a separate guard. It reports a refusal or a missing resource that another component already
decided.

| Site                                        | Message                                                                                      |
| ------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `background-job/external-pane.ts:156`       | socket                                                                                       |
| `background-job/external-pane.ts:164`       | socket                                                                                       |
| `background-job/external-pane.ts:181`       | Tmux pane no longer exists                                                                   |
| `background-job/manager.ts:1933`            | if (!state \|\| !asked \|\| !READ_LEASE_REFUSED.includes(readErrorCode(error))) throw error; |
| `background-job/tmux.ts:91`                 | Caller tmux pane is missing or no longer running                                             |
| `subagent/acceptance.ts:373`                | Verification cancellation refused                                                            |
| `subagent/headless-foreground.ts:2219`      | Another worker launch failed                                                                 |
| `subagent/headless-foreground.ts:3569`      | Headless worker reap refused: ${response.code}: ${response.message}                          |
| `subagent/index.ts:4384`                    | This retained conversation is no longer available.                                           |
| `subagent/native-reap-policy-machine.ts:79` | Automatic reap was refused. ${event.reason}                                                  |
| `subagent/tui-native.ts:5332`               | throw new Error(c.observationError.slice(blocked.length));                                   |
| `subagent/tui-native.ts:7510`               | Worker exit was refused                                                                      |
| `subagent/tui-native.ts:7712`               | throw refusal;                                                                               |
| `subagent/tui-root-reload.ts:130`           | refused while streaming                                                                      |
| `subagent/tui-root-reload.ts:138`           | refused while compacting                                                                     |
| `subagent/tui-worker-server.ts:1773`        | if (decision.code === "stale" && signal?.reason instanceof Error) throw signal.reason;       |
| `workflows/delegated-goals.ts:568`          | Goal stop refused                                                                            |
| `workflows/goal/runtime.ts:1952`            | // throws a stale-context error from every ctx getter, so reporting through the              |
| `workflows/goal/runtime.ts:1963`            | if (!isStaleContextError(error)) throw error;                                                |
| `workflows/goal/settings.ts:115`            | Refusing to save invalid pi-goal settings.                                                   |

### A reap flag left by an earlier process (1, keep)

Reaps in this process now join. Only a reaping flag left on disk by another process reaches this.
Without it two processes reap one group and race on its worktree cleanup.

| Site                          | Message                           |
| ----------------------------- | --------------------------------- |
| `subagent/tui-native.ts:9418` | Group reap is already in progress |

### New watch during owner settlement (1, keep)

Without it the owner's settle step deletes the new watch right after it is created. There is no
flight to wait for, the marker is on disk.

| Site                          | Message                                                |
| ----------------------------- | ------------------------------------------------------ |
| `background-job/watch.ts:277` | Watch cleanup is in progress. Retry creating the watch |

### Retained result checksum (1, keep)

Without it a truncated or replaced result file is returned as the worker's result.

| Site                          | Message                                               |
| ----------------------------- | ----------------------------------------------------- |
| `subagent/background.ts:1220` | Retained background subagent result checksum mismatch |

### Comments, types and test helpers (5, keep)

Not a guard. The pattern scan matched a comment, a type or a test helper.

| Site                                     | Message                                                                                            |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `subagent/goal-parent-notification.ts:5` | type ParentNotifier = (message: string, states: StateRevision[], wakeParent?: boolean) => boolean; |
| `subagent/tui-native.ts:5246`            | private holdPrompt(g: Group, c: Child, message: string \| undefined, stale: boolean) {             |
| `subagent/tui-worker-extension.ts:83`    | (message: string, states: { key: string; revision: string }[], wakeParent = false) => {            |
| `workflows/delegated-goals.ts:405`       | revision                                                                                           |
| `workflows/goal/lifecycle.ts:68`         | // handlers afterward. After session_shutdown every ctx getter throws a stale                      |

### Input validation (2, keep)

Not a concurrency guard. It rejects a malformed request before anything runs.

| Site                                | Message                                       |
| ----------------------------------- | --------------------------------------------- |
| `workflows/delegated-goals.ts:1072` | validate-request                              |
| `workflows/service.ts:1875`         | Expected delegated goal identity and revision |

### The Goal entry the request names is gone (1, keep)

The message is old. These fire only when the entry is missing. Without it the machine writes a
launch failure into no entry.

| Site                                      | Message                           |
| ----------------------------------------- | --------------------------------- |
| `workflows/delegated-goal-machine.ts:565` | Goal identity or revision changed |

## Appendix B. Silent catch sites

Every silent `catch` on this branch, with what its `try` does. The site's own comment is used where
it has one.

| Site                                            | Why it may stay silent                                                                                                         | Source       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------ |
| `background-job/external-pane.ts:423`           | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `background-job/external-pane.ts:481`           | Reads a process command line for display. A failed read shows nothing.                                                         | read by hand |
| `background-job/external-pane.ts:486`           | Reads a process command line for display. A failed read shows nothing.                                                         | read by hand |
| `background-job/external-pane.ts:517`           | Reads a process command line for display. A failed read shows nothing.                                                         | read by hand |
| `background-job/external-pane.ts:555`           | A job (or pane) that is already gone is cancelled.                                                                             | site comment |
| `background-job/index.ts:932`                   | No log is reported as no output.                                                                                               | site comment |
| `background-job/index.ts:967`                   | Expiry retries on the next poll.                                                                                               | site comment |
| `background-job/index.ts:1058`                  | Advisory progress IO cannot suppress independent completion or stall notices.                                                  | site comment |
| `background-job/index.ts:1600`                  | Renders a completion title. A failed render leaves the plain notice.                                                           | read by hand |
| `background-job/manager.ts:374`                 | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `background-job/manager.ts:477`                 | Missing or inconsistent evidence breaks continuity, never proves a stall.                                                      | site comment |
| `background-job/manager.ts:617`                 | Start already failed and its error is thrown right below. Publishing the candidate is a best-effort extra.                     | read by hand |
| `background-job/manager.ts:634`                 | A best-effort write of an optional file. The operation's result doesn't depend on it.                                          | by try body  |
| `background-job/manager.ts:641`                 | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `background-job/manager.ts:644`                 | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `background-job/manager.ts:647`                 | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `background-job/manager.ts:680`                 | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `background-job/manager.ts:698`                 | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `background-job/manager.ts:705`                 | The job may have been cancelled and reaped during launch (#394).                                                               | site comment |
| `background-job/manager.ts:721`                 | same job would only be a stray duplicate (#673).                                                                               | site comment |
| `background-job/manager.ts:733`                 | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `background-job/manager.ts:734`                 | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `background-job/manager.ts:768`                 | unrelated new jobs (#323).                                                                                                     | site comment |
| `background-job/manager.ts:877`                 | Probes a process. A failed probe is passed on as unknown, and the decision below keeps or refuses.                             | by try body  |
| `background-job/manager.ts:894`                 | Probes a process. A failed probe is passed on as unknown, and the decision below keeps or refuses.                             | by try body  |
| `background-job/manager.ts:938`                 | Probes a process. A failed probe is passed on as unknown, and the decision below keeps or refuses.                             | by try body  |
| `background-job/manager.ts:1021`                | Ignore records that cannot identify this pane.                                                                                 | site comment |
| `background-job/manager.ts:1050`                | Probes a process. A failed probe is passed on as unknown, and the decision below keeps or refuses.                             | by try body  |
| `background-job/manager.ts:1383`                | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `background-job/manager.ts:1553`                | A job that can't be read is left out of the listing. Its own status call reports the error.                                    | read by hand |
| `background-job/manager.ts:1573`                | Unreadable records belong to no session here.                                                                                  | site comment |
| `background-job/manager.ts:1584`                | Removed or unreadable jobs drop out, as in list().                                                                             | site comment |
| `background-job/manager.ts:1602`                | Invalid retained records cannot authorize observation.                                                                         | site comment |
| `background-job/manager.ts:1616`                | A job that can't be read is left out of the listing. Its own status call reports the error.                                    | read by hand |
| `background-job/manager.ts:1946`                | A legacy reaper may have removed the job while AgentSH renewed its token.                                                      | site comment |
| `background-job/manager.ts:2052`                | Caching the pane is an optimisation. cancelJob below resolves the pane itself and throws on failure.                           | read by hand |
| `background-job/manager.ts:2056`                | Caching the pane is an optimisation. cancelJob below resolves the pane itself and throws on failure.                           | read by hand |
| `background-job/manager.ts:2061`                | Caching the pane is an optimisation. cancelJob below resolves the pane itself and throws on failure.                           | read by hand |
| `background-job/manager.ts:2115`                | Killing the client below only drops its connection, which AgentSH also treats as cancel.                                       | site comment |
| `background-job/manager.ts:2124`                | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `background-job/manager.ts:2143`                | retain on uncertain identity.                                                                                                  | site comment |
| `background-job/manager.ts:2169`                | Removed meanwhile, or another session's job still being created. Creators hold.                                                | site comment |
| `background-job/manager.ts:2493`                | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `background-job/manager.ts:2606`                | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `background-job/manager.ts:2708`                | Cleanup still waits for the operation to end.                                                                                  | site comment |
| `background-job/retention.ts:17`                | Ownership/identity uncertainty or concurrent removal retains the job.                                                          | site comment |
| `background-job/runner.mjs:213`                 | A best-effort write of an optional file. The operation's result doesn't depend on it.                                          | by try body  |
| `background-job/runner.mjs:265`                 | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `background-job/runner.mjs:342`                 | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `background-job/runner.mjs:352`                 | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `background-job/runner.mjs:356`                 | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `background-job/runner.mjs:363`                 | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `background-job/runner.mjs:407`                 | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `background-job/runner.mjs:410`                 | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `background-job/runner.mjs:424`                 | A best-effort write of an optional file. The operation's result doesn't depend on it.                                          | by try body  |
| `background-job/store.ts:1053`                  | Keep this intent and tombstone for a later cleanup attempt.                                                                    | site comment |
| `background-job/store.ts:1076`                  | An inaccessible legacy tombstone must not block unrelated jobs.                                                                | site comment |
| `background-job/store.ts:1377`                  | Reads lock owner details for a diagnostic message. The message falls back to unknown.                                          | read by hand |
| `background-job/store.ts:1598`                  | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `background-job/store.ts:1607`                  | Another sweeper or the waiter itself removed it first.                                                                         | site comment |
| `background-job/supervised-client.mjs:26`       | A best-effort write of an optional file. The operation's result doesn't depend on it.                                          | by try body  |
| `background-job/supervised-client.mjs:92`       | Parses an optional body or file. A bad one is treated as missing by the check right below.                                     | by try body  |
| `background-job/supervised-read.mjs:297`        | Parses an optional body or file. A bad one is treated as missing by the check right below.                                     | by try body  |
| `background-job/supervisor-auth.mjs:104`        | Do not surface credential contents or paths from JSON/parser/filesystem errors.                                                | site comment |
| `background-job/watch-runner.mjs:137`           | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `background-job/watch-runner.mjs:290`           | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `background-job/watch.ts:336`                   | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `background-job/watch.ts:391`                   | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `background-job/watch.ts:405`                   | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `idle-context-warning/compaction.ts:87`         | Diagnostics cannot allow default-model fallback.                                                                               | site comment |
| `idle-context-warning/index.ts:152`             | The optional abort relay cannot affect native compaction.                                                                      | site comment |
| `idle-context-warning/index.ts:164`             | Reporting cannot re-enable automatic retries.                                                                                  | site comment |
| `idle-context-warning/index.ts:204`             | Status cannot approve.                                                                                                         | site comment |
| `idle-context-warning/index.ts:212`             | Optional observers cannot affect admission.                                                                                    | site comment |
| `idle-context-warning/index.ts:230`             | Durable failed records remain available through /idle-context recover.                                                         | site comment |
| `idle-context-warning/index.ts:243`             | The persisted record and editor draft provide recovery if notification fails.                                                  | site comment |
| `idle-context-warning/index.ts:255`             | Never write into a stale session; stderr is best-effort diagnostics.                                                           | site comment |
| `idle-context-warning/index.ts:554`             | Still pending; a reconnect is not consent.                                                                                     | site comment |
| `idle-context-warning/index.ts:623`             | Keep pending if channel disconnects.                                                                                           | site comment |
| `openai-accounts/accounts-protocol.ts:83`       | Kept. The topology reply type has no error form and the requester has its own timeout. Changing it touches other repositories. | read by hand |
| `openai-accounts/accounts-protocol.ts:99`       | The reply itself failed, so the requester is gone. The activation result was already decided.                                  | read by hand |
| `openai-accounts/accounts.ts:133`               | first publication or invalid descriptor: new monotonic revision.                                                               | site comment |
| `openai-accounts/accounts.ts:196`               | Observers are advisory, never a commit prerequisite.                                                                           | site comment |
| `openai-accounts/accounts.ts:225`               | absent/stale descriptor.                                                                                                       | site comment |
| `openai-accounts/accounts.ts:268`               | best-effort cross-process revocation.                                                                                          | site comment |
| `openai-accounts/accounts.ts:456`               | Changed. A failed sign-in after the request returned is now shown instead of dropped.                                          | read by hand |
| `openai-accounts/accounts.ts:1273`              | Preserve fail-closed revocation on persistence failure.                                                                        | site comment |
| `openai-accounts/accounts.ts:1781`              | Detached startup must stay handled if the UI disappears during replacement or reload.                                          | site comment |
| `openai-accounts/accounts.ts:1800`              | waitUntil is optional for the requester. The pending activation still runs and reports through its own result.                 | read by hand |
| `openai-accounts/model-auth-verification.ts:36` | fail closed below.                                                                                                             | site comment |
| `openai-accounts/runtime-auth.ts:477`           | Credential requests are advisory and must not interrupt runtime authentication.                                                | site comment |
| `openai-accounts/storage.ts:142`                | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `openai-accounts/storage.ts:188`                | A compromised lock may already have been removed by another process.                                                           | site comment |
| `openai-accounts/storage.ts:220`                | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `shared/quiet-state.ts:572`                     | A notice or observer callback. Its failure must not stop the work it reports on.                                               | by try body  |
| `shared/quiet-state.ts:573`                     | The delivery receipt stays settled even if the producer write fails.                                                           | site comment |
| `shared/quiet-state.ts:769`                     | A notice or observer callback. Its failure must not stop the work it reports on.                                               | by try body  |
| `shared/quiet-state.ts:805`                     | An unknown idle state counts as busy, so uncertain wakes wait.                                                                 | read by hand |
| `shared/quiet-state.ts:854`                     | A notice or observer callback. Its failure must not stop the work it reports on.                                               | by try body  |
| `shared/quiet-state.ts:1547`                    | An unknown claim result leaves the completion pending for the next pass.                                                       | read by hand |
| `shared/session-routing.ts:223`                 | Missing current publication may still use the original descriptor.                                                             | site comment |
| `shared/worktree-reap.ts:506`                   | Preserve the last authenticated observation when ownership or inspection is unavailable.                                       | site comment |
| `subagent/acceptance.ts:602`                    | Observation unavailable.                                                                                                       | site comment |
| `subagent/background.ts:723`                    | Malformed records are ignored, never trusted or removed automatically.                                                         | site comment |
| `subagent/background.ts:758`                    | A V3 owner may be between its atomic write and rename. Keep the last.                                                          | site comment |
| `subagent/background.ts:769`                    | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `subagent/background.ts:882`                    | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/background.ts:937`                    | The completion handler already recorded the failure. This only stops a second rejection.                                       | read by hand |
| `subagent/background.ts:957`                    | Observes a background promise so it can't crash the process. Its outcome is reported where it is awaited.                      | by try body  |
| `subagent/dashboard.ts:57`                      | Parses an optional body or file. A bad one is treated as missing by the check right below.                                     | by try body  |
| `subagent/foreground-handoff.ts:109`            | Rendering failures must not stop execution.                                                                                    | site comment |
| `subagent/foreground-handoff.ts:116`            | Persistence failures are handled by the adopter.                                                                               | site comment |
| `subagent/foreground-handoff.ts:127`            | The next update can retry.                                                                                                     | site comment |
| `subagent/goal-executor.ts:188`                 | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `subagent/goal-rpc.ts:85`                       | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `subagent/goal-rpc.ts:91`                       | A deferred shutdown hook must not corrupt its completed RPC receipt.                                                           | site comment |
| `subagent/goal-rpc.ts:116`                      | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/goal-rpc.ts:125`                      | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/guidance-extension.ts:76`             | retain original startup error.                                                                                                 | site comment |
| `subagent/guidance-extension.ts:87`             | Old pending records recover as unavailable, never replay.                                                                      | site comment |
| `subagent/guidance.ts:340`                      | Probes a process. A failed probe is passed on as unknown, and the decision below keeps or refuses.                             | by try body  |
| `subagent/guidance.ts:472`                      | Durable write failure must not crash the event loop.                                                                           | site comment |
| `subagent/guidance.ts:505`                      | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/guidance.ts:662`                      | no answer was manufactured.                                                                                                    | site comment |
| `subagent/guidance.ts:669`                      | Keep the actual waiter alive. The quiet-state reconciler retries from.                                                         | site comment |
| `subagent/guidance.ts:756`                      | A rename may have committed even if fsync failed. Do not roll back and.                                                        | site comment |
| `subagent/headless-foreground.ts:654`           | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `subagent/headless-foreground.ts:845`           | A failed identity record leaves identityConfirmed false, and the launch decision below refuses.                                | read by hand |
| `subagent/headless-foreground.ts:860`           | Invalid metadata never supplies a cross-session title.                                                                         | site comment |
| `subagent/headless-foreground.ts:1415`          | A best-effort write of an optional file. The operation's result doesn't depend on it.                                          | by try body  |
| `subagent/headless-foreground.ts:1444`          | A failed startup status read counts as not ready yet. The startup deadline reports it.                                         | read by hand |
| `subagent/headless-foreground.ts:1458`          | A failed identity record leaves identityConfirmed false, and the launch decision below refuses.                                | read by hand |
| `subagent/headless-foreground.ts:1792`          | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/headless-foreground.ts:2201`          | Rendering cannot abandon a live task.                                                                                          | site comment |
| `subagent/headless-foreground.ts:2222`          | The launch failure is rethrown below. Stopping the group is cleanup on that path.                                              | read by hand |
| `subagent/headless-foreground.ts:2326`          | Existing observer retries; quiet-state receipt IDs deduplicate.                                                                | site comment |
| `subagent/headless-foreground.ts:2992`          | A notice or observer callback. Its failure must not stop the work it reports on.                                               | by try body  |
| `subagent/headless-foreground.ts:2993`          | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `subagent/headless-foreground.ts:3011`          | A failed state write must not strand the other workers or owner lock.                                                          | site comment |
| `subagent/headless-foreground.ts:3028`          | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/headless-foreground.ts:3675`          | Retain the original refusal even when evidence storage fails.                                                                  | site comment |
| `subagent/headless-foreground.ts:3749`          | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/headless-foreground.ts:3868`          | Status-only source.                                                                                                            | site comment |
| `subagent/headless-foreground.ts:3913`          | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/headless-foreground.ts:4596`          | Waits for a reap to end either way. The reap reports its own result.                                                           | read by hand |
| `subagent/headless-foreground.ts:4817`          | Observes a background promise so it can't crash the process. Its outcome is reported where it is awaited.                      | by try body  |
| `subagent/index.ts:717`                         | A best-effort write of an optional file. The operation's result doesn't depend on it.                                          | by try body  |
| `subagent/index.ts:732`                         | continue.                                                                                                                      | site comment |
| `subagent/index.ts:822`                         | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/index.ts:823`                         | Missing config/auth files are fine.                                                                                            | site comment |
| `subagent/index.ts:1015`                        | UI observers must never interrupt cancellation or process ownership.                                                           | site comment |
| `subagent/index.ts:1473`                        | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/index.ts:1475`                        | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/index.ts:3901`                        | Refused automatic reconciliation is the reason for this UI.                                                                    | site comment |
| `subagent/index.ts:4112`                        | The exact attempt already exists even if it ended before handle setup.                                                         | site comment |
| `subagent/index.ts:4566`                        | Shutdown waits for activation to end either way. Its error was reported when it happened.                                      | read by hand |
| `subagent/index.ts:4584`                        | Shutdown of background subagents. A failure here leaves them to the next session's dead-owner cleanup.                         | read by hand |
| `subagent/index.ts:4617`                        | Tool execution reports the missing session identity.                                                                           | site comment |
| `subagent/index.ts:6034`                        | Streaming updates are advisory and must never tear down the.                                                                   | site comment |
| `subagent/index.ts:6418`                        | Retained presentation only; never refresh/control a worker.                                                                    | site comment |
| `subagent/index.ts:6423`                        | Stale owner supplies no title.                                                                                                 | site comment |
| `subagent/native-rpc.ts:270`                    | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `subagent/native-rpc.ts:275`                    | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `subagent/native-rpc.ts:434`                    | A spawn error can occur before the launcher reaches its explicit await.                                                        | site comment |
| `subagent/native-rpc.ts:441`                    | EOF also instructs the anchor to clean up its owned group.                                                                     | site comment |
| `subagent/native-rpc.ts:446`                    | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/native-rpc.ts:458`                    | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/native-rpc.ts:480`                    | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `subagent/native-rpc.ts:490`                    | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `subagent/native-rpc.ts:1107`                   | A waiter owns its own rejection path.                                                                                          | site comment |
| `subagent/native-rpc.ts:1235`                   | State reconstruction failures must be visible, not silently lose output.                                                       | site comment |
| `subagent/native-rpc.ts:1307`                   | Tool update rendering is best effort.                                                                                          | site comment |
| `subagent/native-rpc.ts:1372`                   | Tool update rendering is best effort.                                                                                          | site comment |
| `subagent/operator-mode.ts:32`                  | An unknown stop state counts as failed and is listed in result.failed.                                                         | read by hand |
| `subagent/permission-proxy.ts:176`              | The child is already shutting down; the parent treats a missing.                                                               | site comment |
| `subagent/permission-proxy.ts:240`              | Observes a background promise so it can't crash the process. Its outcome is reported where it is awaited.                      | by try body  |
| `subagent/permission-proxy.ts:282`              | Observes a background promise so it can't crash the process. Its outcome is reported where it is awaited.                      | by try body  |
| `subagent/permission-proxy.ts:448`              | until the parent authenticates, and execute() rechecks every command.                                                          | site comment |
| `subagent/permission-proxy.ts:465`              | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/permission-relay.ts:204`              | Observes a background promise so it can't crash the process. Its outcome is reported where it is awaited.                      | by try body  |
| `subagent/permission-relay.ts:205`              | Observes a background promise so it can't crash the process. Its outcome is reported where it is awaited.                      | by try body  |
| `subagent/permission-relay.ts:208`              | caller reaches its own await of the attestation promise.                                                                       | site comment |
| `subagent/permission-relay.ts:258`              | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/permission-relay.ts:338`              | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/permission-relay.ts:341`              | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/permission-relay.ts:344`              | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/permission-relay.ts:347`              | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/permission-relay.ts:610`              | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/permission-relay.ts:613`              | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/permission-relay.ts:616`              | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/pi-auto-goal-backend.ts:760`          | No authenticated retained Draft identity is available.                                                                         | site comment |
| `subagent/pi-auto-goal-backend.ts:778`          | Do not leak runner errors, unverified rows or a successor's Draft identity.                                                    | site comment |
| `subagent/pi-auto-goal-backend.ts:915`          | Preserve an empty list only when no snapshot rows can safely be extracted.                                                     | site comment |
| `subagent/pi-auto-goal-clear.ts:193`            | Invalid snapshots have no safely extractable resource rows.                                                                    | site comment |
| `subagent/pi-auto-repository-bindings.ts:62`    | A branch with no configured remote has none. The binding falls back to the default remote below.                               | read by hand |
| `subagent/pi-invocation.ts:66`                  | Refuse unverifiable package metadata.                                                                                          | site comment |
| `subagent/result-artifact.ts:157`               | Malformed metadata is not expanded into diagnostic prose.                                                                      | site comment |
| `subagent/resume.ts:176`                        | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/retained-conversation.ts:88`          | Malformed or oversized rows cannot authorize a tool status.                                                                    | site comment |
| `subagent/tui-native.ts:1605`                   | Index refresh from a file watch event. The 60 s timer and every operation refresh it again.                                    | read by hand |
| `subagent/tui-native.ts:1623`                   | Periodic index refresh. Operations that need the index read it themselves and report errors.                                   | read by hand |
| `subagent/tui-native.ts:1631`                   | Periodic index refresh. Operations that need the index read it themselves and report errors.                                   | read by hand |
| `subagent/tui-native.ts:1642`                   | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `subagent/tui-native.ts:1659`                   | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `subagent/tui-native.ts:1749`                   | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-native.ts:1777`                   | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/tui-native.ts:1788`                   | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/tui-native.ts:1806`                   | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-native.ts:1811`                   | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-native.ts:1854`                   | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/tui-native.ts:1861`                   | Restores a legacy lock file. If it fails the lock stays retired, which is the safe side.                                       | read by hand |
| `subagent/tui-native.ts:1865`                   | Restores a legacy lock file. If it fails the lock stays retired, which is the safe side.                                       | read by hand |
| `subagent/tui-native.ts:1911`                   | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-native.ts:1916`                   | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-native.ts:1976`                   | The message stays in backgroundFailure for the next attempt.                                                                   | site comment |
| `subagent/tui-native.ts:1997`                   | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `subagent/tui-native.ts:2023`                   | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-native.ts:2024`                   | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-native.ts:2027`                   | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `subagent/tui-native.ts:2035`                   | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-native.ts:2046`                   | Invalid metadata cannot authorize a title or navigation.                                                                       | site comment |
| `subagent/tui-native.ts:2280`                   | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/tui-native.ts:2296`                   | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/tui-native.ts:2316`                   | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/tui-native.ts:2366`                   | A refused group must not block other finished owners in this batch.                                                            | site comment |
| `subagent/tui-native.ts:2371`                   | A later session activation retries the bounded sweep.                                                                          | site comment |
| `subagent/tui-native.ts:2740`                   | A dead process plus an unavailable authenticated endpoint proves closure.                                                      | site comment |
| `subagent/tui-native.ts:3011`                   | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/tui-native.ts:3021`                   | Writes the retention keep-reason report. It is a diagnostic only.                                                              | read by hand |
| `subagent/tui-native.ts:3069`                   | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/tui-native.ts:3316`                   | Observes a background promise so it can't crash the process. Its outcome is reported where it is awaited.                      | by try body  |
| `subagent/tui-native.ts:3822`                   | Retain the original refusal even when evidence storage fails.                                                                  | site comment |
| `subagent/tui-native.ts:4034`                   | Publish completion below so the owner can release its own fence.                                                               | site comment |
| `subagent/tui-native.ts:4171`                   | Path observation unavailable. The reducer fails closed.                                                                        | site comment |
| `subagent/tui-native.ts:4204`                   | Workspace observation unavailable. The reducer fails closed.                                                                   | site comment |
| `subagent/tui-native.ts:4239`                   | Retained manifest or evidence unavailable.                                                                                     | site comment |
| `subagent/tui-native.ts:4296`                   | Reads a pending idle decision for status. Without it status shows none.                                                        | read by hand |
| `subagent/tui-native.ts:4367`                   | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/tui-native.ts:4397`                   | The next observation retries.                                                                                                  | site comment |
| `subagent/tui-native.ts:4467`                   | Without readable saved evidence the worker stays as last observed.                                                             | site comment |
| `subagent/tui-native.ts:5016`                   | Retain the cancelled state when process-death evidence is unavailable.                                                         | site comment |
| `subagent/tui-native.ts:5029`                   | Retain the causal error and the separate observation failure.                                                                  | site comment |
| `subagent/tui-native.ts:5306`                   | An unreachable worker leaves its saved receipts on disk.                                                                       | site comment |
| `subagent/tui-native.ts:5451`                   | Unverifiable delivery evidence must never authorize deleting prompts.                                                          | site comment |
| `subagent/tui-native.ts:6047`                   | Observes a background promise so it can't crash the process. Its outcome is reported where it is awaited.                      | by try body  |
| `subagent/tui-native.ts:6052`                   | Observes a background promise so it can't crash the process. Its outcome is reported where it is awaited.                      | by try body  |
| `subagent/tui-native.ts:6403`                   | The unreaped worker remains available for explicit repair.                                                                     | site comment |
| `subagent/tui-native.ts:6409`                   | The in-memory fence still avoids repeated attempts in this manager.                                                            | site comment |
| `subagent/tui-native.ts:6701`                   | cancelIdleDescendant right below reports whether the descendant stopped.                                                       | read by hand |
| `subagent/tui-native.ts:6845`                   | The retained failure remains visible through status and output.                                                                | site comment |
| `subagent/tui-native.ts:7026`                   | Nothing is written before this check, so a Goal launch had no effect.                                                          | site comment |
| `subagent/tui-native.ts:7265`                   | Rendering cannot abandon a live foreground execution.                                                                          | site comment |
| `subagent/tui-native.ts:8058`                   | A busy or older worker keeps running until reap, as before.                                                                    | site comment |
| `subagent/tui-native.ts:8647`                   | Status identity remains useful without a trusted transcript.                                                                   | site comment |
| `subagent/tui-native.ts:8856`                   | Reads retained report text for output. Without it output falls back to the outcome summary.                                    | read by hand |
| `subagent/tui-native.ts:8957`                   | A launch in flight commits or backs out before cleanup takes its inventory.                                                    | site comment |
| `subagent/tui-native.ts:9217`                   | Missing/invalid legacy evidence remains fail-closed below.                                                                     | site comment |
| `subagent/tui-native.ts:9541`                   | Preserve the reap failure. A slow or failed refresh must not hide it.                                                          | site comment |
| `subagent/tui-native.ts:10162`                  | Fresh verification below fails closed without the current manifest.                                                            | site comment |
| `subagent/tui-root-diagnostics.ts:46`           | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/tui-root-test-extension.ts:51`        | Test diagnostics must not affect worker lifecycle behavior.                                                                    | site comment |
| `subagent/tui-root-test-extension.ts:217`       | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/tui-root-test-extension.ts:594`       | Observes a background promise so it can't crash the process. Its outcome is reported where it is awaited.                      | by try body  |
| `subagent/tui-root-test-extension.ts:1546`      | Reads optional evidence. Missing evidence counts as absent, which keeps the record or refuses the action below.                | by try body  |
| `subagent/tui-root-test-extension.ts:1895`      | Observes a background promise so it can't crash the process. Its outcome is reported where it is awaited.                      | by try body  |
| `subagent/tui-worker-client.ts:93`              | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `subagent/tui-worker-client.ts:177`             | Retained status is a fallback for a gone socket. Without it the original socket error is thrown.                               | read by hand |
| `subagent/tui-worker-extension.ts:163`          | Unreadable policy must never grant access or strand an unattended TUI.                                                         | site comment |
| `subagent/tui-worker-extension.ts:254`          | A stale TUI must not affect worker execution.                                                                                  | site comment |
| `subagent/tui-worker-extension.ts:266`          | Best-effort observability only.                                                                                                | site comment |
| `subagent/tui-worker-extension.ts:277`          | A stale TUI must not affect worker execution.                                                                                  | site comment |
| `subagent/tui-worker-extension.ts:311`          | Guard handoff failure leaves allowed() false. The caller reports the authority failure.                                        | read by hand |
| `subagent/tui-worker-extension.ts:312`          | Guard handoff failure leaves allowed() false. The caller reports the authority failure.                                        | read by hand |
| `subagent/tui-worker-extension.ts:358`          | Best-effort abort during shutdown. The process ends right after.                                                               | read by hand |
| `subagent/tui-worker-extension.ts:371`          | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-worker-extension.ts:374`          | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-worker-extension.ts:382`          | Signals a process that may already be gone. ESRCH means it is.                                                                 | by try body  |
| `subagent/tui-worker-extension.ts:419`          | still record a bounded startup diagnostic in the launch-owned file.                                                            | site comment |
| `subagent/tui-worker-extension.ts:445`          | Diagnostic logging must not weaken fail-closed shutdown.                                                                       | site comment |
| `subagent/tui-worker-extension.ts:765`          | The controller stays in its safe state directory. The removal error is rethrown.                                               | read by hand |
| `subagent/tui-worker-extension.ts:886`          | Metadata unavailable: preserve the last accepted presentation.                                                                 | site comment |
| `subagent/tui-worker-extension.ts:942`          | An unreadable identity does not prove that the owner ended.                                                                    | site comment |
| `subagent/tui-worker-extension.ts:1155`         | Conversation observation must not interrupt tool execution.                                                                    | site comment |
| `subagent/tui-worker-extension.ts:1167`         | Conversation observation must not interrupt tool execution.                                                                    | site comment |
| `subagent/tui-worker-extension.ts:1491`         | Reject invalid/stale writes visibly; never silently truncate a user's rename.                                                  | site comment |
| `subagent/tui-worker-server.ts:458`             | Preserve unreadable evidence as an observation, not an absent report.                                                          | site comment |
| `subagent/tui-worker-server.ts:482`             | Unknown authority fails closed.                                                                                                | site comment |
| `subagent/tui-worker-server.ts:642`             | Observes a background promise so it can't crash the process. Its outcome is reported where it is awaited.                      | by try body  |
| `subagent/tui-worker-server.ts:833`             | Failed reads never establish a successful settlement.                                                                          | site comment |
| `subagent/tui-worker-server.ts:1009`            | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `subagent/tui-worker-server.ts:1090`            | Keeps the dispatch queue alive. The caller of the failed request gets its error.                                               | read by hand |
| `subagent/tui-worker-server.ts:1585`            | A reported compaction failure is definitive: release the reservation.                                                          | site comment |
| `subagent/tui-worker-server.ts:1745`            | Cancellation must still release the admission lane.                                                                            | site comment |
| `subagent/tui-worker-server.ts:1799`            | Abort remains fail-closed.                                                                                                     | site comment |
| `subagent/tui-worker-server.ts:1827`            | The timeout must still release the admission lane.                                                                             | site comment |
| `subagent/tui-worker-server.ts:1931`            | Cancellation stays fail closed even if persistence is unavailable.                                                             | site comment |
| `subagent/tui-worker-server.ts:1966`            | Final observed verification evidence decides whether cleanup may continue.                                                     | site comment |
| `subagent/tui-worker-server.ts:2085`            | Persistence failure never permits sealing or deletion.                                                                         | site comment |
| `subagent/tui-worker-server.ts:2303`            | Parses an optional body or file. A bad one is treated as missing by the check right below.                                     | by try body  |
| `subagent/tui-worker-server.ts:2380`            | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-worker-server.ts:2398`            | Close still releases authenticated transport.                                                                                  | site comment |
| `subagent/tui-worker-server.ts:2404`            | replacement extension must never race writes from its old instance.                                                            | site comment |
| `subagent/tui-worker-server.ts:2409`            | Cleanup still releases the socket on storage failure.                                                                          | site comment |
| `subagent/tui-worker-server.ts:2424`            | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-worker-server.ts:2428`            | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-worker-store.ts:118`              | Untrusted or incomplete launch directories are not executable discoveries.                                                     | site comment |
| `subagent/tui-worker-store.ts:217`              | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-worker-tmux.ts:344`               | A job directory without metadata was reaped or never started. It owns nothing.                                                 | site comment |
| `subagent/tui-worker-tmux.ts:396`               | A notice or observer callback. Its failure must not stop the work it reports on.                                               | by try body  |
| `subagent/tui-worker-tmux.ts:624`               | A killed client means the server did not answer in time, not a tmux error.                                                     | site comment |
| `subagent/tui-worker-tmux.ts:779`               | The process may exit after tmux's live snapshot but before /proc is.                                                           | site comment |
| `subagent/tui-worker-tmux.ts:1152`              | Release the gate shell now instead of leaving it to wait for the ceiling.                                                      | site comment |
| `subagent/tui-worker-tmux.ts:1154`              | Release the gate shell now instead of leaving it to wait for the ceiling.                                                      | site comment |
| `subagent/tui-worker-tmux.ts:1476`              | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `subagent/tui-worker-tmux.ts:1545`              | Retain the safe failure diagnosis if the owned pane still validates.                                                           | site comment |
| `subagent/tui-worker-tmux.ts:1648`              | Missing, unsafe or stale diagnostics never authorize startup or mask exit evidence.                                            | site comment |
| `subagent/tui-worker-tmux.ts:1700`              | Missing or changed placement is not authority to capture elsewhere.                                                            | site comment |
| `subagent/tui-worker-tmux.ts:1808`              | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
| `subagent/tui-worker-tmux.ts:1842`              | Intent is a durable fence before every pane request, not a record made afterward.                                              | site comment |
| `subagent/tui-worker-tmux.ts:2221`              | Crash after verified kill-pane but before tombstone publication: only.                                                         | site comment |
| `workflows/delegated-child.ts:106`              | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `workflows/delegated-goals.ts:577`              | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `workflows/delegated-goals.ts:602`              | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `workflows/delegated-goals.ts:612`              | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `workflows/delegated-goals.ts:627`              | Refused or unavailable exact bindings remain explicitly unknown.                                                               | site comment |
| `workflows/delegated-goals.ts:634`              | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `workflows/delegated-goals.ts:822`              | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `workflows/delegated-goals.ts:1659`             | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `workflows/delegated-goals.ts:1684`             | Keeps a queue alive after a failure. The caller of the failed work still gets its error.                                       | by try body  |
| `workflows/goal/command-registration.ts:104`    | Pi invalidates command ctx when the session is replaced while a.                                                               | site comment |
| `workflows/goal/lifecycle.ts:95`                | Background retry of merged-worktree cleanup. Failures are recorded per worktree and shown in the worktree list.                | read by hand |
| `workflows/goal/lifecycle.ts:310`               | Leave malformed history untouched and fail closed rather than guessing.                                                        | site comment |
| `workflows/goal/pr-tool.ts:359`                 | Observes a background promise so it can't crash the process. Its outcome is reported where it is awaited.                      | by try body  |
| `workflows/goal/runtime.ts:426`                 | Protocol publication must not interrupt canonical Goal persistence.                                                            | site comment |
| `workflows/goal/runtime.ts:1652`                | Archiving is best-effort; it must never prevent clearing the active goal.                                                      | site comment |
| `workflows/goal/runtime.ts:1885`                | Best effort: stale goal guards still prevent follow-on tool calls.                                                             | site comment |
| `workflows/goal/settings.ts:163`                | Best-effort cleanup must not replace the save result.                                                                          | site comment |
| `workflows/goal/workflow-mutex.ts:46`           | An unsuccessful broadcast cannot grant ownership.                                                                              | site comment |
| `workflows/goal/workflow-mutex.ts:84`           | Protocol listeners must ignore unusual objects without interrupting sibling listeners.                                         | site comment |
| `workflows/service.ts:821`                      | Presentation reads keep the durable cache when child observation fails.                                                        | site comment |
| `workflows/service.ts:933`                      | A repository whose worktrees can't be listed is skipped while looking for this path.                                           | read by hand |
| `workflows/service.ts:969`                      | Without ancestry the worktree view shows no worker links. Presentation only.                                                   | read by hand |
| `workflows/service.ts:1049`                     | Without the worker list the worktree view shows no worker links. Presentation only.                                            | read by hand |
| `workflows/service.ts:1111`                     | Counts changed files for a worktree list. A failure shows no count.                                                            | read by hand |
| `workflows/service.ts:1126`                     | An unreadable identity is not proof the session created the worktree, so it isn't marked as created here.                      | read by hand |
| `workflows/service.ts:1145`                     | An unreadable identity is not proof of ownership, so no owner is shown.                                                        | read by hand |
| `workflows/service.ts:1917`                     | The original persistence error is rethrown right below.                                                                        | read by hand |
| `workflows/worktree/session.ts:55`              | Notification errors after switching have historically returned failed too.                                                     | site comment |
| `workflows/worktree/settings.ts:191`            | Releases a leftover file, socket or lease. A failure leaves it for the next cleanup or for its own expiry.                     | by try body  |
