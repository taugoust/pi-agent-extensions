# Exhaustive finite lifecycle recovery

```sh
nix develop .#quint --command node spec/lifecycle/tlc/check.mjs --out /tmp/lifecycle-tlc
nix develop .#quint --command node --experimental-transform-types \
  --test spec/lifecycle/tlc/*.test.mjs
```

The first command includes the tests. `check.mjs` also invokes this runner after the existing Quint
simulation, scenarios, witnesses and mutations. Differential adapters and their 22 product plants
remain unchanged. The baseline is 21 caught and `completion-redelivered` missed.

## What the result means

The checked graph property is **AG EF_user strictClean**. Every state reachable in a selected finite
slice must have some finite path consisting entirely of user controls to strict clean. The checker
exports the complete graph, seeds a backward search with every strict clean state, then traverses
only edges whose destination records `actor = "user"`. Every transition records its actor. A later
setup, worker death, launch completion, CI result, PR merge or internal wake cannot supply an
escape. The fixed point has no path-length limit. Optional infinite stuttering does not invalidate
an existing finite recovery path. Conversely, a clean initial state cannot hide a later trap.

Strict clean requires all of the following.

- No worker process and every attempt reaped, including stopped Goal-held coordinators.
- No held lock, pending launch intent, attached attempt, open request or active Goal.
- No running or terminal unreaped job, and no active watch.
- No owned checkout or pending checkout operation.
- Every retained artifact released to the user **and reported** as retained.
- No pending batch cleanup or retained initial-dispatch receipt obligation.

`Retained` is not deletion. Dirty files, branch identity, completion provenance and unmerged commits
remain intact. This is the explicit audited user retention path in #600. Ordinary automatic cleanup
still obeys its clean/merge gates. `reported` is independent of the tree phase. Dropping the release
or the report is caught separately. Clearing a saved Goal is not forgetting it. Main has no saved
Goal forget command, and none is invented here.

## Shared semantics and product correspondence

`finite.qnt` imports the same `state`, `queries`, `attempts`, `goals`, `worktrees` and `jobs`
modules used by simulation and differential testing. Core moves call those exact guards and effects.
`userControls.qnt` adds explicit authenticated user stop and audited retention. Stop represents an
enforced process stop followed by observed death. It does not assume the worker cooperates, seals,
finishes a turn or exits spontaneously. Descendants can be stopped and reaped bottom-up by the user.
Stop cancels owned jobs and outstanding requests. Retention neither discards nor merges work.

The receipt, batch-manifest and stable-content notification envelope is intentionally explicit.
Those facts do not exist in the original `S` record. In main mode it represents the code paths in
#618, #619 and #573. `product-conformance.mjs` measures thirteen product facts before acceptance,
including the same-runtime no-child Start failure and dirty/unmerged retention. Its focused probes
and tests fail when the main envelope's assumptions become stale. The native shell seams and
limitations of these probes are documented in that file. A denied normal Resume or normal batch reap is checked as a **control
obligation**, not falsely reported as a global recovery trap. Stop/reap and audited force batch reap
remain in the recovery relation. In particular #619's identity blocker is gated by `!request.force`
in `shared/worktree-reap-plan-machine.ts`. Its force alternative must not disappear from the model.

Reference mode is a separately labelled proposal, not a claim about main. It adds an authenticated
launcher cancellation that fences the exact unallocated operation before releasing its intent, an
initial-receipt recovery route, absence reconciliation before the ordinary old-batch identity
blocker, and semantic-content notification dedupe. Unknown delivery must remain fenced. The proposal
must not redispatch an ambiguous initial prompt. None of these candidates changes product code.

Every run invokes `quint compile --target tlaplus`. The emitted module is not maintained by hand.
The only appended TLA+ defines temporal harnesses and graph observations, not lifecycle effects.
Source hashes and the generated TLA+ are retained with the report. Quint's `--out` emits compiler
JSON rather than the TLA+ text, so the runner captures complete stdout to a regular file. It rejects
missing module delimiters. There is no generated-code cache to go stale.

## Finite coverage

These are exhaustive **scenario slices**, not an exhaustive Cartesian product of the full model.
Each prefix uses guarded steps reachable from `initialState`. Recovery is enabled at every prefix
boundary, including an intent before allocation, a locked preparation and a running first prompt.
The first recovery command freezes setup. All enabled user recovery interleavings are explored. No
TLC state or depth constraint truncates this closure.

| Slice | Reachable prefix and recovery coverage                                                 |
| ----- | -------------------------------------------------------------------------------------- |
| 0     | Same-epoch Start intent with no allocated attempt                                      |
| 1     | Plain retained worker with an ambiguous initial dispatch receipt                       |
| 2     | Two attempts of one task, reused worktree, later removal, old batch root               |
| 3     | Active waiting coordinator with arbitrarily many same-content internal wakes           |
| 4     | Dirty stopped work at the two-commit bound, with unmerged work retained                |
| 5     | Worker-owned job at the three-line log bound, watch, question and root-owned job       |
| 6     | Interrupted preparation, stale lock, two parent crashes and restart at epoch three     |
| 7     | Coordinator and running borrower sharing a checkout                                    |
| 8     | Terminal settled worker, one final notice, then arbitrarily much stuttering            |
| 9     | Completed checkout whose PR merged an earlier head, with newer unmerged and dirty work |

All original task, tree, job, PR and attempt ID domains remain declared. The prefixes select which
are active, rather than silently deleting domains. Retry covers two attempts. Other prefixes use one
attempt per active task. Three attempts remain available as declared but a third launch is not
covered. Requests cover an open question here. Quint scenarios and differential tests continue to
cover guidance and idle decisions. The PR slice covers merged old head versus newer tip, not every
possible PR/CI ordering. The two jobs cover both root and worker ownership, not two-worker delivery
races. Multiple Goals, deeper ancestry and arbitrary concurrent combinations of these slices are not
proved. These limits are deliberate to keep exhaustive runs measured in minutes.

Unbounded user-prompt and activation counters cannot grow in the recovery suffix. It creates no new
work. Internal wakes are different. They remain enabled forever. Their ever-changing private run
sequence is quotiented by equality to the last delivered token, while semantic outcome and summary
stay unchanged. Main resets the delivery eligibility on each wake. Reference preserves it. This
finite equality quotient keeps the infinite wake/notice cycle instead of capping the counter or
disabling wakes at a bound. There is one waiting worker per notification slice, so fairness is
attached to that worker, not a disjunction that could starve another worker.

## Temporal checks and independent oracle

`tlx` is an independent native checker, not Java TLC. Every graph run uses `tlx -tlc -workers 1`.
The exact generated module and configuration also run through Java TLC. Complete state counts,
full-state labelled node and edge multisets, and reverse-recovery verdicts must agree. The graph
VIEW is injective. Its `raw` field serializes every state variable, so it cannot merge states or
truncate paths. `-view` affects rendering as well. Insignificant whitespace in the two engines'
value printers is normalized, while every field and transition remains in the comparison.

Both engines also check the temporal configurations. The recovery harness closes the environment and
weakly fairly schedules setup and user recovery. Its `<>[] strictClean` check exercises fair
termination of that particular recovery controller. This is additional evidence, **not** the
existential graph property and not a promise that every environment execution eventually recovers.

The independent notification harness excludes user recovery. Weak fairness requires the selected
worker's internal wakes. Strong fairness requires delivery when it becomes eligible repeatedly. The
checked property is eventual stability of an observable delivery bit. Every notice toggles the bit,
even if it would otherwise be a state no-op. A final notice followed by infinite stuttering is
quiet. Infinitely many notices after unchanged outcome/summary are not. New user prompts and new
semantic content are outside this harness. They may legitimately create a new notice.

## Known main failures and sensitivity

`expected.json` records exact failure classes, issues, causes and shortest prefixes. New classes
fail. Stale entries fail. Shortest traces must match the documented prefixes. The unallocated-intent
classifier requires the actual empty-attempt, same-epoch, paused, first-intent structure. An
unrelated intent trap is not accepted under that name. Complete state graphs and temporal
counterexamples are saved under `--out`. Main is not declared recoverable merely because its known
failures matched. Reference mode must have no recovery traps or denied controls and must pass
temporal checks.

Six semantic plants are required to fail in reference mode. The first four reproduce the requested
regressions. They alter guards or effects rather than searching output prose for a bug name.

| Plant               | Required evidence                                                        |
| ------------------- | ------------------------------------------------------------------------ |
| `receipt`           | Ambiguous retained Resume has no normal repair route (#618)              |
| `batch`             | Old root blocks ordinary reap even when the checkout is absent (#619)    |
| `start-intent`      | No-allocation Start keeps its intent and has no finite user cleanup path |
| `notifications`     | Same-content wakes can produce infinitely many notices (#573)            |
| `retention-release` | Retained files remain harness-owned                                      |
| `retention-report`  | Released retained files lack a user-visible retention report             |

The old Quint `recover(s)` is still a bounded strategy diagnostic. It no longer rotates the epoch of
a live parent, keeps stopped coordinators as clean or ignores owned trees. Its random result is
reported but is not used as a proof or a catch-all expected failure. A focused stale-lock scenario
keeps the existing recovery mutation meaningful despite the known unallocated-intent failure.

## Fail-closed execution

The runner has a five-minute total deadline, a two-minute compile deadline and a thirty-second
per-check deadline. `--timeout SECONDS` overrides only the total deadline. Timeout, signal, missing
tool, malformed output, missing completion marker, missing count, empty/truncated/incomplete graph,
missing observation, oracle disagreement, unexpected verdict or stale failure entry exits nonzero.
Timeout kills the process group. Native graph memory is limited to 256 MiB with spilling disabled.
Java is limited to a 512 MiB heap. The report records failures as well as successes. Downloads are
not performed by the runner. The Nix toolchain supplies modules and runtimes offline.
