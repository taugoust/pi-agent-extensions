# Explicit owner-coordinator worktree completion

Completion is an explicit owner/coordinator judgment, not PR/CI detection. The one exception is a PR
recorded on a goal with `goal_pr`: when it merges, the goal runtime matches its branch and
repository, marks the coordinator's worktree complete with the reason `PR merged: <url>`, and
records a narrow merged-PR cleanup request before running normal guarded cleanup. All cleanup
safeguards below still apply. Neither worker exit, reaping, release nor a clean checkout marks work
complete. A coordinator is a role using the existing parent/child relationship, not an additional
security hierarchy.

## Existing command and service surfaces

- `/worktree complete <subagent-task-id> <rationale>` confirms and records completion only.
- `/worktree cleanup <subagent-task-id>` separately confirms cleanup of an already completed
  harness-owned checkout and branch.
- The owner-session workflow service accepts
  `operation: "start", action: "worktree.complete", taskId, reason` or
  `action: "worktree.cleanup", taskId`, with its existing `sessionId`, `serviceEpoch` and
  `requestId` envelope and confirmation-dialog protocol. A cleanup request cannot replace the
  rationale. Caller-supplied owner/profile fields and path-based completion are rejected.

The snapshot advertises `capabilities.ownedWorktreeCompletion: true` and returns owner-only
`worktreeCompletions` audit entries, including cleaned resources after they leave the worktree
inventory. Entries contain the completion marker plus `path`, `branch` and recorded `retained`
state; `worktreeCompletionError` separately reports unreadable audit inventory without disabling
unrelated workflows. These are audit data, not deletion capabilities.

Owner identity comes from the current Pi context's session manager, checked against the existing
private ownership registry. Worker identity comes from the existing owner-bound subagent
`sessionSource` method (manifest, attempt, runtime and worker-state validation). Its inventory is
used only to locate that identity; retained list snapshots are not cleanup authority. An unrelated
session or a child posing as a coordinator cannot clean the parent's resources. No coordinator
profile string grants additional permission. These additions require neither goals nor Git for
unrelated workflow operations, and add no worker hierarchy, watchers or native UI changes.

## Audit and ordering

The ownership record's additive `completion` field stores version, task/owner/deciding session,
rationale, timestamp, immutable branch OID and reference-history fingerprint. Optional
`retain: true` explicitly prevents cleanup. This backend metadata safeguard has no automatic
unretain operation; releasing retention requires explicit operator review of the private ownership
record. Existing failed/preparing/error records and non-successful worker evidence remain retained.
Repeated completion returns the original decision and cannot move its snapshot to a newer branch.

The durable phases are `marked` → `removal-pending` → `worktree-removed` → `cleaned`. A merged-PR
request records the associated goal ID, canonical PR ref/repository and branch alongside the
completion marker. This metadata is set only by the authenticated, repository-matched merge path. It
is not a standalone capability: retries re-read the associated goal state and require that the PR
remain recorded as merged. They preserve the original completion rationale and branch/history
snapshot. Registry writes fsync the temporary record, atomically rename it, then fsync the
directory. Cleanup keeps registry metadata after both resources are removed. A blocked attempt
preserves its phase and a truthful `blockedReason`; retrying is idempotent. Remaining-file and
protected-state refusals name up to ten sorted, escaped relative paths and report when more paths
are omitted. Guarded refusal errors use the same bounded diagnostic. Worktree removal is non-force;
branch deletion compares the exact expected OID, even when that commit has not been merged. No merge
inference or automatic merge is performed.

Provisioning, resume, release and completion share task serialization and an exclusive filesystem
lock. Interrupted locks are **not** stolen automatically; an operator must inspect the interrupted
operation before clearing a lock. Completed checkouts cannot be resumed through the worker launcher.

## Cleanup safeguards

Every destructive operation rechecks ownership, source/common-directory and administrative inode
identity, branch association/history, release status, current session/idle state, agent evidence and
filesystem inventory. Cleanup refuses main/user worktrees, reused/replaced paths, moved/linked
checkouts, branches checked out elsewhere, locked/stale registrations, dirty tracked files,
untracked/ignored files, untracked empty directories, protected index flags and initialized
submodules. In coordinator cleanup, an ignored directory with no files beneath it does not block,
even when nested below an unignored directory. Ignored build-output directories with a known name
(`node_modules`, `target`, `dist`, `build`, `out`, `.direnv`, `.venv`, `.cache`, `.next`, `.turbo`
and Python caches) are removed with their contents. Any other ignored file blocks. Files, symlinks
and unrelated untracked empty directories still block. Cleanup never uses force removal or accepts
an arbitrary caller path.

General `/worktree cleanup` synchronously inspects same-UID Linux processes' current directories and
open descriptors. Unsupported platforms or inaccessible evidence fail closed, preserving an explicit
reason. A busy coordinator outside the target checkout does not make that checkout active; a
coordinator whose current directory is inside the target remains protected, as do real processes,
borrowers, retained worker evidence and managed-worker activity. Coordinator cleanup-on-reap uses
its authenticated native/foreground worker controllers and supervised-job cleanup instead; by the
explicitly accepted scope, it does not inspect arbitrary untracked editors, terminals, shells, or
other non-harness processes. Known managed workers using the checkout block reap until reaped, and
unavailable relevant controller evidence fails closed. This narrower policy does not imply arbitrary
external processes are idle. Registry release alone is not proof that a user has stopped using the
checkout.

A missing path is accepted only after durable removal intent and only when Git registration/branch
evidence excludes a moved checkout. Reuse after removal blocks branch deletion. Ref history/stat
fingerprints detect advance-and-reset/replacement, in addition to OID changes. Missing reflog
evidence blocks cleanup. Checks are repeated immediately before destructive Git calls; ordinary
Git/filesystem operations do not provide an atomic lock against arbitrary non-cooperating external
processes, so this does not claim an OS-wide transaction.

Manual `/worktree complete` remains mark-only and never creates an automatic cleanup request. Old
blocked markers without merged-PR request metadata are not migrated or retried; use manual guarded
`/worktree cleanup` or reap after reviewing the blocker. Pending merged-PR requests retry only at
`agent_settled` and after session restoration has bound and restored the owner context. There is no
periodic scanner, model wake, or goal activation. Completed goals may finish an already-authorized
cleanup request. Paused or safety-stopped goals defer it until an authorized resume; missing,
cleared, ambiguous or unreadable goal state, and a removed or no-longer merged PR, also defer
without mutation. Retry operations serialize overlapping boundaries and are fenced by
session/context replacement and shutdown. A new boundary is retained if an older retry is still
unwinding.

Confirmation remains mandatory on both manual command and service paths. Cancellation/context
replacement invalidates the operation. Automatic cleanup is limited to the explicit durable
merged-PR request described above.

## Offline verification

```sh
node --experimental-transform-types --test \
  shared/worktree-completion.test.ts \
  shared/worktree-completion.integration.test.mjs \
  workflows/worktree-completion-service.test.mjs \
  workflows/delegated-service.test.mjs
```

The tests cover lifecycle ordering/idempotence, explicit completion, fixed snapshots, actual
disposable Git checkout/branch deletion, command confirmations, service identity/schema, retained
evidence, ignored/untracked/empty-directory artifacts (including nested empty ignored directories),
active fixture processes, inaccessible process evidence, changed/replaced branches/checkouts, linked
paths, late artifacts and post-removal persistence failure recovery. Actual-Git tests create all
repositories/worktrees under disposable temporary directories and restrict the test process
inventory to fixture processes via a test-only filesystem seam. No production worktree, preserved
evidence, live goal, provider or native application is modified.
