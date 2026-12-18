# AgentSH host worktree resources

Design only. Nothing here implements or authorizes a migration. Related experiments are
[#756](https://github.com/taugoust/pi-agent-extensions/issues/756) and
[#766](https://github.com/taugoust/pi-agent-extensions/issues/766).

## Decision and scope

Move worktree resource mechanics into one Linux, per-user, per-host AgentSH Go service. Require
AgentSH for worker worktree operations. Keep records host-local and assign each worktree to one
host. Detached session supervisors are clients of this service, never independent registry writers.
The service outlives sessions. Session stop, worker exit, daemon restart and clean status alone
never authorize completion, resource release, deletion or expiry. Keep current Pi-driven automatic
attachment release on authenticated reap and provisioning rollback, including
`subagent/headless-foreground.ts:3562` and `shared/subagent-worktrees.ts:1116`. Release still
retains the checkout and branch. No macOS implementation, nix-config change, merge, implementation
publication or deployment is part of this design. Publishing this design draft after coordinator
review is separate from publishing an implementation.

All existing guarantees and trigger-specific behavior remain unchanged. Keep the Quint files under
`spec/lifecycle` unchanged. The existing traces from `spec/lifecycle/diff/worktrees.mjs` must drive
the Go implementation through the Pi adapter, not a second simplified model. This changes where
mechanics execute, not who decides work is disposable.

## Evidence and existing building blocks

Inspected Pi baseline is `8c85f94970109e5b6113be184e53530d23cb2388`. Primary inputs are the G01–G32
yardstick read with `git show feat/worktrunk-worktrees:.dev/worktree-approaches-study.md`, the local
review `/tmp/worktree-shrink-review.md`, prototype `0b93e0b90fd029e27398f1f54c5a840429b7443c` and
its `docs/shared-worktree-ledger-prototype.md`, and both issue bodies and #766's result comment.
Study line references describe its older baseline. File ranges below refer to the inspected Pi
baseline, not those historical offsets.

The review correctly identifies one store today. `OwnedWorktree` embeds completion and reap markers
in `shared/subagent-worktrees.ts`. There is one atomic record publisher at lines 306–347. The
prototype measured 500 added and 414 removed production lines, net growth of 86. It retained policy
and observations. It is not evidence that moving JSON helpers alone saves code.

AgentSH primary baseline is `origin/develop` at `b2902a9e9264440f6072bd2fd8831263fe34fbe5`,
inspected using `git show` without switching or editing its checkout. The checkout itself is
`overlays` at `1388b7e3`. Earlier reads of that revision were superseded by develop source snapshots
and counts.

- `internal/session/manager.go` owns in-memory sessions and workspace mappings. `execution.go` has
  command lanes, queued writers, activity leases and finalization admission. Develop also has
  separate background lanes, drain-waiter ordering, command signal attribution and permanent
  workspace sealing. These counters and leases are in-memory, not a restart-safe host activity
  inventory. The older `shutdown.go` is absent on develop. Session teardown and command cancellation
  still do not own Pi completion.
- `internal/workspace/shadow/shadow_linux.go` has fsynced private JSON publication, review hashes,
  immutable accept snapshots and prepared/applying/applied finalization. These are useful patterns.
  Develop adds `OpenMaterialized` for caller-owned staged roots without copying/deleting either
  tree. Shadow rsync, `.git` exclusions and finalized-directory cleanup still are not linked-Git
  ownership, dirty-source copying or permission to delete a retained Pi checkout.
- `docs/detached-supervisor-contract.md` establishes HTTP JSON over Unix sockets and durable
  supervisor identities. Its Stage 1 unauthenticated description is not the current control API.
  `internal/api/detached_control.go` checks EventToken using `X-AgentSH-Detached-Control-Token`, an
  operation allowlist and exact exchange incarnation. Existing allowlisting does not include this
  proposed resource API.
- `internal/api/child_capability.go` binds native child credentials to session, child, peer PID,
  process start identity and lifetime. Develop adds peer-derived child attribution, optional native
  peer pins, fixed process-group control claims and expiring remote claims requiring live peer pins.
  Its child peer guard refuses new parent-only endpoints even without a header. Preserve those
  distinctions. None grants coordinator cleanup authority.
- Pi `shared/agentsh-mode.ts`, `sandbox/api.ts`, `sandbox/operator-auth.ts` and the REST transport
  and authentication publication in `sandbox/index.ts` already distinguish full, limited and
  unavailable modes. Selected full supervision never falls back to native effects. Keep that rule.
  The internal trusted transport getter must not expose credentials to model results or commands.

This proposal adds a host resource service, durable activity reconciliation and Git effect fencing.
None is claimed to exist already in AgentSH telemetry or shadow finalization.

## Boundary

| Pi retains decisions                                                                                 | Go owns mechanics and independent refusal guards                                                   |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Worktree settings, naming intent, explicit dirty include/exclude choice and launch preflight policy  | Canonical discovery, fixed base resolution, collision allocation, snapshot capture and copying     |
| Authenticated session, task, attempt and supervision decisions                                       | Durable exact identity and attachment graph, capability scope and record CAS                       |
| Borrow/resume/release admission, retention and forget policy                                         | Serialized graph mutations, identity/activity observations, durable publication and guarded forget |
| Consent UI and exact manual loss approval                                                            | Preview facts and compatible loss fingerprint, effect-time equality and Git effects                |
| Immutable completion rationale and trigger selection                                                 | Persist supplied admitted marker, intent/effect/ack journal and verified effect receipts           |
| Goal status, permission, canonical PR/repository/head matching and fresh forge queries               | Local Git history/ancestry evidence and exact-OID branch compare-and-delete                        |
| Attempt outcomes, borrower exemptions, nested ancestry, root-last reap plan and force audit decision | Managed activity evidence, exact authorized scope, physical rechecks, bounded audit persistence    |

Keep the pure TS provisioning, host, completion, reap, reap-plan and merged-reap decision reducers.
Go does not independently infer their policies. Pi receives typed observations and selects the next
admitted transition/effect. Go validates that requested record changes and effects match the exact
prior revision and authenticated identities. It independently refuses stale identities, unsafe
paths, changed losses, unknown activity or effects outside the delegated scope. Do not expose a
`save arbitrary JSON` or `run arbitrary git` endpoint. A worker cannot promote itself to controller
by sending `actor`, `ownerSessionId`, a path, a profile or an ancestry array.

Keep manual command and workflow-service confirmation surfaces. Moving preview generation must not
turn confirmation into a generic force flag. General cleanup and coordinator reap keep their
different activity surfaces. Shadow Draft review/apply/discard remains a separate protocol.

## Service, locks and activity

Use one host-local service socket and private state directory for the user. Validate the configured
state filesystem is local. An NFS-backed home/XDG state directory requires an explicit local state
root override, not a silent fallback. Acquire a stable, never-unlinked singleton `flock` before
listening or reading mutable authority. Pin its inode and validate its owner, mode and non-symlink
ancestry. Do not replace it on restart. A second service refuses startup. This singleton flock must
be on host-local storage. Different hosts may manage different trees of the same NFS repository and
destination root, so host singleton exclusion is insufficient.

Also hold stable per-resource and allocation-namespace effect flock descriptors. A small effect
supervisor inherits the relevant descriptors and retains them until the literal-argv Git child and
its process group are positively quiescent. It must survive resource-service death and must not
release locks merely because its parent disappeared. Fence Git helpers that can survive daemon
crash, not just Go goroutines. Descriptor inheritance uses an explicit allowlist. Commands do not
inherit controller credentials. Persist effect identity before spawning the helper, with a start
handshake before Git dispatch and a durable terminal receipt afterward. Restart can acquire the
singleton while an old helper still holds resource locks, but cannot replay or inspect-and-mutate
that resource concurrently. Lost helper identity, uncertain descendants or an unverifiable receipt
blocks recovery. Killing a helper is not proof its Git descendants ended. This mechanism needs
hard-kill tests before becoming a trusted replacement for existing cross-process locking.

Shared common-Git-directory and physical destination namespace scopes also need cross-host
coordination. Place stable never-unlinked flock files in validated shared per-user lock directories
under the common directory and physical allocation root, keyed by canonical shared scope. Linux
NFSv4.2 with `local_lock=none` uses server-coordinated flock, not a local mutex. Acquire shared
scopes in deterministic order and retain their descriptors in the surviving effect supervisor. Keep
durable shared allocation reservations and effect intent with exact host/boot/process-start,
owner/incarnation, requested branch/path and captured base. These contain resource coordination
facts, not a second host-local Pi lifecycle registry. A different host must see the reservation
before it can select or mutate that namespace. Local inode-based keys alone cannot identify shared
scope because NFS device numbers vary.

Flock lease expiry after partition is not positive owner death. Retain the existing shared
owner-publication/death protocol alongside flock unless equivalence is demonstrated. An unresolved
foreign-host owner or preparing reservation blocks takeover even if flock becomes available. Neither
age, heartbeat loss nor reboot of the observing host proves foreign death. Recheck exact reservation
incarnation, path/ref occupancy and physical/history evidence after every wait and immediately
before effects. NFS flock or filesystem I/O errors stop dispatch and retain ambiguous intent.
Expected-OID branch deletion is not allocator split-brain prevention. Lease expiry with an old
executor still running remains a residual distributed-filesystem risk. Do not remove the
owner-evidence backstop or claim guaranteed fencing across an unbounded network partition.
Cross-host lease-loss and reservation tests are a cutover gate, not a presumed property of flock.

Port existing owner-lock publication, positive death proof and exact-incarnation release for legacy
and shared-scope locks. No age-based or PID-only stealing. Preserve bounded allocation waits and
cancellation-safe FIFO placeholders. Cancellation of a queued waiter cannot let a later allocation
pass its running predecessor. Mutation disk-lock contention remains fail-fast, not an allocation
queue. Acquire sorted common-repository and canonical physical destination namespace keys.
Same-basename repos and symlink aliases must collide in the same namespace. Recheck discovery after
every wait.

Register all supervised controllers, workers, commands, jobs and direct writers against canonical
resource identity, exact attempt, host/boot/start identity and supervisor incarnation. Add durable
start intent and terminal evidence, and reconnect inventory from authenticated controllers and job
supervisors. Freeze managed writer admission during the corresponding effect guard and execution.
Preserve current busy-versus-queue ordering and root/borrower exemptions. A heartbeat timeout, empty
new in-memory map, missing systemd unit or broken socket is unknown, never idle. Do not replace
existing authenticated Pi attempt/reaped evidence with a process count. Reconcile surviving
processes on restart before admitting reuse or removal. This is required new work, not an existing
complete AgentSH process/file index.

General cleanup retains `worktreeHasActiveUsers` behavior exactly in Go. Scan same-UID Linux `/proc`
cwd and descriptors, strip the deleted suffix, cap at 16,384 processes and 65,536 descriptors, and
preserve error handling. Cwd/fd ENOENT, ESRCH and EACCES are skipped as today. Other scanner
failures refuse cleanup. Process-stat errors other than disappearance refuse. Exclude only the
authenticated reserved idle owner's exact process when the existing exemption applies, not the
daemon or every process in that session. Coordinator reap continues to use managed controller/job
evidence only. Do not add arbitrary editor blocking to reap. General cleanup therefore retains its
existing scanner visibility limits. Neither surface claims an OS-wide transaction against external
writers.

## Proposed authenticated API

These routes are proposed additions, not currently supported AgentSH endpoints. Use bounded HTTP
JSON over the private host Unix socket. `GET /api/v1/worktree-resources/capabilities` advertises
schema version, host identity and service incarnation. Reject unavailable or incompatible service
versions before worker dispatch. No shell fallback. Limited approval-only transports cannot call
this API.

A trusted Pi controller registers through its identity-verified supervisor control channel. Extend
the explicit detached-control allowlist for registration only after validating the existing
EventToken and exact supervisor generation/incarnation. The host service verifies the supervisor's
own authenticated registration and Unix peer UID/start identity, then mints a separate controller
capability bound to Pi session/runtime epoch, supervisor identity, host, peer process and allowed
scope. Nested scopes derive from authenticated controller ancestry and exact attempts, not request
claims. Use a proposed `X-AgentSH-Resource-Capability` header on the host socket. Check scope and
lifetime on each request and at dispatch. Child capabilities remain limited to worker operations and
never acquire marking, consent or recursive cleanup rights. Scrub all tokens from subprocess
environments and logs. Existing socket permissions alone are insufficient delegation.

All mutating envelopes carry `version`, `requestId`, service incarnation, controller epoch,
operation kind, a discriminated subject and an operation-specific payload.

- A `managed` subject names the exact owner/task/child and resource ID. It requires the prior
  committed record revision/digest, or an explicit expected-absent condition for creation.
- A `manual-workflow` subject names the authenticated controller/session, workflow/request ID and
  exact physical or administrative plan snapshot/digest. Manual add binds source/common-dir, fixed
  base, destination and expected absence. Manual removal/prune binds the exact existing
  checkout/admin candidate and current approved losses. No worker identity or `OwnedWorktree` record
  is fabricated for user worktrees or administrative candidates. Worker capabilities cannot invoke
  this subject. Pi retains current explicit confirmation and effect-time authorization on both
  command and service surfaces. Activity, dirty/loss, ownership and inventory policies remain
  operation-specific. This subject does not bypass a guard or turn manual authority into automatic
  cleanup authority.

Reject unknown fields, duplicate JSON keys, trailing data, invalid identities and excessive lengths.
Use typed conflict, denied, busy, unknown-evidence and ambiguous-effect errors. An ambiguous timeout
never means not-started. `requestId` is idempotent only with the identical payload digest and
authenticated principal.

| Request                                               | Result and permitted scope                                                                                |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/worktree-resources/inspect`             | Fresh bounded full registry and physical/activity observations, record revision and typed preview         |
| `POST /api/v1/worktree-resources/plan`                | Fixed-base allocation or removal/prune preview with exact plan ID and digest. No Git mutation             |
| `POST /api/v1/worktree-resources/transition`          | Typed reserve/attachment/mark/retain/audit/forget transition with prior revision and Pi decision evidence |
| `POST /api/v1/worktree-resources/effects`             | One admitted add, copy, ignored-clean, remove, branch-delete or exact admin-prune effect                  |
| `GET /api/v1/worktree-resources/requests/{requestId}` | Durable intent, receipts, pending reducer acknowledgement and truthful blockers                           |
| `POST /api/v1/worktree-resources/ack`                 | Exact verified effect receipt and next admitted marker, never caller-asserted effect success              |
| `POST /api/v1/worktree-resources/cancel`              | Cancel exact request. Return not-dispatched or reconciliation-required, not speculative rollback          |

An effect first closes the applicable managed admission gate and rereads records under resource
locks. It issues a fresh challenge over the live trusted controller channel. Pi reruns its current
owner/session/cancellation, idle/pending-message, consent and Goal/PR guards in existing order and
returns the exact effect digest, challenge, controller decision epoch and allowed action. The
service checks the response is current before dispatch and performs its fresh physical checks. Any
wait or approval that invalidates observations causes the existing revalidation sequence to run
again. Pi serializes its context changes with this dispatch as its current guards do. This is not
stronger atomic Goal pause semantics across two processes. Reconnect invalidates outstanding
challenges and requires a fresh Pi decision. Permission is never replayed from the journal.

### Digests and effect-time checks

Use versioned, domain-separated SHA-256 envelopes with canonical ordered fields and length-prefixed
byte strings. Shared golden vectors define Go/TS encoding. Preserve existing legacy fingerprint
algorithms inside these envelopes. Do not silently substitute a new hash for old consent or branch
history evidence. The exact serialized record bytes have a separate digest and monotonic revision. A
plan digest is not a capability and cannot authorize changed state.

- Allocation/add binds requested settings/root, canonical source/common-dir and destination
  namespace, literal branch and chosen collision name, exact base OID, relative cwd, dirty choice
  and source snapshot digest. Recheck root aliases, occupancy, fixed OID, containment and source
  before add. Keep all-child preflight before creation and failed/preparing retention after
  ambiguous add.
- Include binds staged binary patch, unstaged binary patch, status, sorted untracked paths, bytes,
  modes and symlink targets using existing capture semantics. Preserve 32 MiB bounds, no-follow
  reads, ignored exclusions, HEAD-only include, unresolved/index/submodule refusals and source
  recapture before and after copying. Exclude does not acquire an include-byte requirement.
- Attachment transitions bind prior and replacement attempts, released state, exact borrower and
  supervisor graph and fresh reusable physical/managed activity checks. No path-only resume.
- Mark binds the Pi judgment, rationale, actor, owner/task, original timestamp, branch OID/name,
  history digest and filesystem type. Repeat marking preserves the existing immutable judgment. The
  existing narrow merged-tip refresh reducer remains Pi policy, not an arbitrary overwrite.
- Automatic ignored-clean/removal binds resource/record incarnation, trigger, attachment scope,
  completion or reap intent, expected branch OID/history and typed non-ignored/protected inventory.
  Reinspect immediately at existing effect barriers, including before non-forced Git removal.
  Ignored bytes are not consent losses and do not become a new automatic refusal predicate.
- Manual destructive removal binds current `removal-preview.ts` loss fingerprint and exact Git
  inventory/administrative identity. Hash non-ignored unrecoverable bytes, modes, symlinks, staged
  delta and nested submodule losses as today. Ignored path/type inventory participates, not ignored
  file contents. Ignored-byte churn alone does not demand reconfirmation. Changed ignored inventory
  or changed approved loss does. Keep command/service confirmation and inventory revalidation.
- Branch-delete is a separate effect binding prior verified checkout removal, exact ref name/OID,
  history fingerprint, trigger and fresh Pi merge/PR permission. Recheck absence, registration, no
  reused path and ref history, then `git update-ref -d <exact-ref> <expected-oid>`. Preserve
  `worktree-completion-host.ts:365–420` exactly. It builds a fingerprint and reads the reflog only
  when the exact branch ref exists. A present branch with missing/unreadable history refuses. A
  branch already absent does not acquire a new reflog requirement. Its absence follows the existing
  intent, registration and reconciliation guards.
- Admin-prune binds the one exact administrative candidate and approved index/HEAD/reflog/pseudoref
  recovery losses. Re-read them at effect time. Never use bulk prune or integrated-branch cleanup.

Activity evidence is fresh admission input, not a hash cached until lease expiry. Missing evidence
refuses at the same policy boundary. Retain all original guard ordering and trigger distinctions.
Non-forced Git removal and ref CAS narrow races but cannot atomically lock external editors or all
Git writers. No new same-UID hostile-process security claim is made.

## Records and legacy migration

Proposed layout under `<local-state-root>/agentsh/worktree-resources/v1` has mode 0700. Use
`${XDG_STATE_HOME}` only when validated host-local. Keep the durable state off runtime tmpfs. Use
private 0600 records, fsynced temporary-file publication, atomic rename and directory fsync,
including forget. Validate parents, files and sizes without following symlinks.

- The record ID is `sha256(ownerSessionId NUL taskId)`. Immutable
  `resources/<record-id>/generations/<generation-id>/payload.json` preserves the full v1
  `OwnedWorktree` payload. Completion, reap, borrowers, retain, audits, failed/preparing and
  optional legacy identity fields remain distinct. Preserve unknown additive payload fields across
  updates.
- The same immutable generation has `journal.json`. It binds request IDs to principal, payload
  digest, intended effect/revision, observations, verified receipts and reducer acknowledgements. It
  references exact earlier immutable generations for retained request history. Never overwrite an
  existing generation or infer authority from the numerically newest directory.
- One mutable `resources/<record-id>/head.json` is the sole per-resource commit point. It names the
  exact payload and journal generation paths and their digests, revision, prior head digest, host
  assignment and import provenance. A journal-only update still commits a generation whose head
  references the exact unchanged payload and new journal. A typed forget first satisfies existing
  attempt/borrower, retention/audit and pending branch-duty guards, then commits a tombstone head
  before any eligible history collection. After durable commit, normal ownership inventory and
  counts exclude that logically forgotten record. Recovery still validates the tombstone as the
  latest authority and never resurrects an older payload by scanning generation directories. Reusing
  a logical ID requires an explicitly admitted expected-tombstone/new-incarnation transition, not
  treating retained old generations as a new record.
- Publication order is generation files written privately and fsynced, generation directory and
  newly created ancestors fsynced, then temporary head written and fsynced, atomic head rename and
  resource-directory fsync. No effect dispatch or acknowledgement precedes the required durable
  head. Under resource locks, recovery validates the committed head and every referenced digest.
  Unreferenced generations are incomplete publication, not authority to execute or report success. A
  committed intent whose receipt was not committed requires fresh effect reconciliation.
- Manual operations use a separate namespace, not managed ownership records.
  `manual/<sha256(controller-session NUL workflow-id)>/generations/<generation-id>/plan.json` stores
  the immutable exact physical/admin plan and confirmation binding. Its `journal.json` records
  authenticated request digest, intent, verified receipts and acknowledgements.
  `manual/<workflow-key>/head.json` is the sole commit point referencing the exact plan/journal
  paths and digests, revision and prior head digest. Apply the same generation-file, directory,
  temporary-head, rename and directory-fsync ordering above. Durable intent precedes each effect. On
  restart, resolve the head, reconcile ambiguous effects and require fresh Pi confirmation or
  permission wherever the existing workflow requires it. This journal neither adopts a user tree
  into managed inventory nor makes manual add/removal/prune a worker lifecycle operation.
- `request-index/<request-id>.json` is only a rebuildable lookup from authenticated request to
  discriminated managed-resource or manual-workflow heads. Request status and idempotency always
  resolve through the respective committed head/journal. The index is not a second authority. A
  batch has per-resource commits, not a fabricated atomic cross-resource transaction. Pi's existing
  preflight and partial-failure rules remain in charge.
- `locks/` has stable host-local flock files and legacy owner-lock evidence. `activity/` holds
  managed start/terminal evidence and unresolved recovery facts. These do not infer completion.

Keep existing limits of 16 KiB per ownership payload, 10,000 inventory records, warning above 1,000,
32 borrower rows and 32 audits. Journal/control records need separately documented bounded schemas
and backpressure, never silent eviction. Preserve pending branch duty and audit evidence when
pruning. Full inventory validation must still detect malformed neighboring records even for an
owner-filtered lookup. Reading a legacy record alone never upgrades its authority.

Migration is explicit and quiescent, not dual-write. First distribute a Pi version capable of using
the service while preserving the old backend for unmigrated installations. Stop legacy writers and
positively verify all relevant controller/job processes, locks and surviving Git effects. Acquire
old allocation/record locks using their existing proof and namespaces. An unknown legacy owner
blocks import. An operator must not enable an old binary alongside the service.

Import exact private files from Pi's `state/subagent-worktrees-v1`, including failed reservations,
completion branch duties and audits. Verify filename hash, schema, modes, bounds, identities and all
inventory before publishing an import manifest. Record original bytes/digests and the exact host
assignment. Preserve optional missing fields and fail-closed legacy NFS-history behavior. Do not
fill missing historical identities with present-day observations and call them approved. Publish the
imported generation and cutover marker durably before accepting new mutations. Retain the original
directory read-only as migration evidence. New Pi refuses native mutation for a cutover registry.
Old Pi does not understand that marker, so process quiescence/version exclusion is mandatory, not a
marker-based security guarantee. No runtime fallback after cutover.

A crash before committed cutover leaves the legacy store authoritative and service writes disabled.
A crash after cutover leaves the service authoritative. Recovery checks manifest digests, never
merges two divergent inventories. Rollback requires another quiescent guarded export with all
pending intents represented and old readers proven compatible. Otherwise retain and recover forward.
NFS checkout mounts remain supported with the existing inode/birth/history comparison semantics.
Host-local records do not authorize two hosts to mutate the same tree. Different trees on the same
NFS repo/root remain coordinated through the shared scopes above. Host transfer is an explicit
quiescent handoff, not automatic shared-state discovery or foreign-host lock stealing.

## Guarantee ledger

Every row below is unchanged behavior. P means Pi decisions. A means AgentSH mechanics. References
are Pi baseline paths under `shared/` unless another directory is named.

| ID  | Enforcement side and retained mechanism                                                                                                                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G01 | P selects isolation or explicit sharing. A creates separate checkout and validates real relative cwd containment. `subagent-worktrees.ts` provisioning and worker context remain the contract                                               |
| G02 | P approves exact plan. A captures base OID/root, literal ref, bounded collision name and occupancy, then revalidates after waits. Preserve `workflows/worktree/add-flow.ts` guards                                                          |
| G03 | P requires explicit include/exclude. A preserves staged/unstaged binary state, bytes, modes, links, ignored exclusion, bounds and before/after source digest. Refuse unresolved/protected unsafe include                                    |
| G04 | A serializes common repos and physical namespace aliases with bounded names and cancellation-safe queues. Keep `worktree-lock-machine.ts` allocation ordering                                                                               |
| G05 | P authenticates task/attempt and inherited supervision. A stores and scope-checks exact creator/source/common-dir/checkout identities. Profiles and paths confer no authority                                                               |
| G06 | A privately validates bounded records and atomically fsyncs publication. Preparing/failed reservations survive ambiguity. No automatic replan after uncertain add                                                                           |
| G07 | A serializes cross-process mutation, publishes complete legacy lock owners, uses positive owner death and exact release. Local/shared effect flocks retain owner-evidence backstops, not age/PID recovery                                   |
| G08 | P retains supervised/released reuse policy. A persists distinct creators/borrowers and exact supervisor graph and releases only the exact attachment. No borrowed-root deletion by default                                                  |
| G09 | P admits only expected released prior attempt. A rechecks physical/managed activity and CAS. Completed or removal-journaled trees cannot resume                                                                                             |
| G10 | P keeps completion and retention triggers. A never equates exit/release/clean/reap with completion. Failed/preparing/retain evidence blocks cleanup and reusable trees survive                                                              |
| G11 | A compares checkout/admin incarnations, common-dir, branch registration and overlaps. Refuse moved, linked, symlinked or replaced resources, not just changed SHA                                                                           |
| G12 | A ports `worktree-physical-identity.ts` NFS device exceptions with inode/birth/fs-type evidence. Missing legacy branch history still refuses. No distributed transaction claim                                                              |
| G13 | A preserves OID plus ref-history/incarnation fingerprints, including advance/reset and same-OID replacement detection. An existing exact branch requires readable reflog/history. Absent branches use existing absence reconciliation       |
| G14 | A ports the exact general same-UID cwd/fd scanner and its skips/caps. Coordinator reap uses authenticated managed evidence only. P retains exact owner/idle exemptions. Unknown managed evidence refuses                                    |
| G15 | P selects only attributable non-user cleanup. A freshly validates inventory and refuses main/bare/current, locked/stale, foreign or ambiguous resources. Naming conventions never prove ownership                                           |
| G16 | A reinspects staged/unstaged, non-ignored untracked and special artifacts at effect time and uses non-forced removal. P preserves bounded escaped blocker reporting and ordering                                                            |
| G17 | A preserves protected index flags, initialized submodule/local state and sparse-checkout distinctions from `workflows/worktree/git.ts`. Clean porcelain alone is insufficient                                                               |
| G18 | A keeps ignored-output removal without force and empty untracked-directory tolerance. Non-ignored files block. P does not turn ignored bytes into retained data or new consent losses                                                       |
| G19 | A computes compatible exact manual loss/path/index/admin snapshots. P confirms them. Changed losses or ignored inventory require new preview/consent, not ignored-byte churn                                                                |
| G20 | P rechecks session/context cancellation, idle/messages, Goal permission and ownership through live per-effect authorization. A rejects stale challenge/epoch and repeats physical guards. Both manual surfaces still confirm                |
| G21 | P makes explicit immutable authenticated completion with rationale and branch/history snapshot. A persists the admitted decision. Repeat mark preserves original. Manual mark remains mark-only                                             |
| G22 | A journals intent before effects and receipts after verified effects. P applies unchanged reducer acknowledgements. Removal, branch deletion and save failure remain separate retryable duties with truthful blockers                       |
| G23 | P keeps completion versus reap absence rules distinct. A verifies durable intent or explicit guarded absence reconciliation, missing registration and no reused path before branch continuation                                             |
| G24 | P keeps root retention versus descendant checkout-only cleanup. A supplies local exact PR-head/published-default ancestry. Unmerged descendant branch survives. Explicit manual completion may delete approved unmerged branch              |
| G25 | P matches exact owner/Goal/repository/branch/canonical PR/head, rereads merge and permission on retries and defers paused/stopped/cleared/missing/ambiguous state. A never schedules unauthorized periodic retry                            |
| G26 | P separately authorizes branch deletion. A freshly checks absence/history and atomically compare-deletes expected OID. External history changes still lack a global atomic lock                                                             |
| G27 | P plans authenticated nested ancestry/exact attempts descendants before root, protects borrowed roots and reconciles missing attribution conservatively. A verifies scoped effects. P refuses final ack while attributable resources remain |
| G28 | P worker force remains audit-only with bounded reason/provenance. A durably appends and preserves earlier audits. It never force-deletes. Manual approved loss remains a different operation                                                |
| G29 | P proves no attempt/borrower needs metadata and no pending completion branch duty. A verifies latest record/path/ref absence before durable forget. Keep retain/audits and inventory bounds without eviction                                |
| G30 | P preserves pure reducers, Quint invariants and all stale-borrower/foreign-session guards. A is driven by the same real-operation trace transport and projection. No weakened model or new expected mismatch                                |
| G31 | A uses bounded literal argv, isolated Git env/routing, disabled hooks/prompts and cancellation with positively observed termination. No implicit shell expansion, remote fetch, cd or hook shortcut                                         |
| G32 | P retains exact administrative-loss consent. A inventories index, HEAD, reflog and pseudoref evidence and prunes only the authorized candidate. No bulk integrated-branch cleanup substitute                                                |

## Restart and crash behavior

| Boundary                                 | Required recovery                                                                                                                                                             |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before durable prepare/intent            | No effect dispatched. Identical request may be replanned only when no ambiguous reservation exists                                                                            |
| After prepare, before/inside add or copy | Keep exact preparing/failed record and any partial tree. Report inspection needed. Never allocate a replacement silently                                                      |
| Service death with Git child alive       | Old effect supervisor keeps per-resource fences. New service refuses conflicting dispatch until exact terminal/death evidence. No mutex-only recovery                         |
| Effect returned, receipt/save lost       | Query exact request and inspect actual Git/filesystem state. Verify effect before receipt/ack. Do not trust transport success or replay a destructive command blindly         |
| Checkout removed, branch remains         | Retain separate branch duty, verify registration absence/path not reused, obtain fresh Pi authorization and history/OID checks before delete                                  |
| Branch gone, acknowledgement lost        | Verify exact branch absence and prior intent, then persist truthful phase. Recreated refs or paths block reconciliation                                                       |
| Worker or Pi controller crashes          | Keep attachment/retention evidence. Revoke live capabilities and reconcile jobs/processes. Exit does not mark complete or permit cleanup. Pi decides exact release/reap/retry |
| Supervisor/service restarts              | Rotate service incarnation and controller challenges. Reauthenticate exact supervisor generations and reconstruct activity. Durable intents survive, permissions do not       |
| Host reboot or evidence corruption       | Reconstruct local process evidence with boot/start identity. Never treat reboot, PID reuse or missing files as cleanup authority. Unknown or invalid records block            |

No background janitor resumes old Goal authorization. Recovery may reconcile facts and report
blockers without Pi. Any new destructive effect must re-enter the unchanged Pi policy with fresh
observations. Completion `cleaned` finishes branch duty. Reap `cleaned` can retain a branch. Do not
collapse these states into a single service lifecycle.

## Same-trace differential and validation plan

Keep `worktrees.qnt`, `worktreeGuards.qnt`, lifecycle composition and scenario/random ITF inputs
unchanged. Add a backend transport seam to `spec/lifecycle/diff/worktrees.mjs`. Replay each same
trace against current TS resources and Pi policy plus Go resources in isolated temp repositories,
agent directories and host-service state. Use real HTTP over private Unix sockets and real Git. Do
not test only a Go reducer facsimile.

Keep the existing moves, initial foreign session sharing task/child IDs, negative reap probes,
stale-borrower guards, failed-operation lock probes and known-abstraction mismatch handling.
`World.provision`, release, mark, merged cleanup and reap call the real Pi adapters. Project the
Go-backed records into the same `record`, `present`, `branchOid`, `dirty`, sorted `attached` and
`completed` fields that `World.project` currently observes. Verify refs, registration and checkout
bytes independently rather than trusting API self-report. Normalize only transport IDs, service
incarnations and physical fixture roots, not decisions, effects or attachment identities. Compare
every move/probe, not just final state. A Go-only mismatch blocks migration. Do not expand expected
mismatches to accommodate a bug. The prototype's reported 77 traces/17 moves is historical evidence,
not a validation run for this design.

Explicitly strengthen the transport fixtures for existing `parentCrash`, `parentRestart` and
`takeOver` moves without changing their model inputs or projections. The current TS adapter writes a
synthetic dead PID lock. The Go-backed fixture must launch a real old holder/effect helper, publish
its exact identity and acquire the actual locks, then hard-kill the holder where the trace crashes
it. Preserve an independently running Git child/helper case. Restart with empty service memory and
drive takeover through the real positive-death path. Assert live-holder and unknown/foreign-owner
refusal, death-proven takeover, exact-incarnation release and unchanged record/path/ref/attachment
projection after each move. Never implement takeover by deleting a lock file, discarding a
reservation or returning simulated success. Paired TS runs retain their current projection and
expected-abstraction behavior. Separate real-process parity fixtures cover their synthetic-lock
limitation rather than weakening the Go checks.

Add transport vectors for forged controller/child scope, wrong peer/start identity, stale
generation, replayed challenge, changed request under same ID, malformed/oversized records and
unavailable full mode. Add parity cases for manual consent, ignored bytes versus inventory, sparse
flags/submodules, NFS identities, exact scanner skip/error cases, managed-only reap, and allocation
cancellation versus mutation contention. Existing TS tests remain until paired Go integration
coverage passes.

Hard-kill service, controller and effect helper at every durable publication, spawn handshake, Git
effect, receipt and reducer-ack boundary. Include a Git child surviving service death, competing
service startup, surviving jobs, branch advance/reset, reused path, partial import and mixed-version
refusal. Adapt #766's actual-driver crash matrix, not its shared runner as a new authority. Run
`workflows-runtime`, `subagent`, `spec-lifecycle-diff`, `spec-lifecycle` and format checks, plus Go
unit/race/integration suites. Preserve baseline diagnostics rather than claiming a clean typecheck
from matching pre-existing errors. Real NFS deployment testing remains a separate acceptance item.

## Measured inventory and estimated cost

Measurements use `wc -l` with comments/blanks and `rg -n` function/lease/effect searches on the
revisions above. These are physical source counts, not semantic complexity. New Go code is not
implemented or measured. Ranges are engineering budgets derived from candidate existing regions,
with retained policy excluded and explicit new service costs included. No line-saving gate is
claimed satisfied.

| Existing inventory             | Measured lines and candidate regions                                                                                                                                             |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared/subagent-worktrees.ts` | 1,649. Validation/types 35–172, Git runner 196–305, records 306–484, queues 508–644, capture 680–786, reuse 898–1084, allocation/provision 1121–1649                             |
| Lock and identity              | `worktree-lock.ts` 146, `process-owner.ts` 67, `process-owner-evidence.ts` 53, `worktree-physical-identity.ts` 73                                                                |
| Completion                     | Host 725, driver 194, reducer 494. Host scanner 44–98, physical/inventory/history roughly 246–418, effects 459–665. Reducer retained                                             |
| Reap                           | Driver 519, reducer 211, planner reducer 517, merged host 123, merged reducer 286. Policy reducers retained                                                                      |
| Other retained policy          | Host reducer 286, provisioning reducer 211. No deletion credit                                                                                                                   |
| Manual Git and preview         | `workflows/worktree/git.ts` 935, `removal-preview.ts` 160. Inventory 327–369, admin evidence roughly 371–563 and 807–897, flags roughly 652–722. UI/format/routing portions stay |
| Existing AgentSH seams         | Pi mode 210, sandbox API 404, operator auth 8, sandbox index 5,918. No wholesale deletion credit                                                                                 |
| AgentSH exemplars              | Develop session manager 2,074, execution 941, checkpoint 281, shadow Linux 1,431. Shutdown module absent. Reference material, not measured reusable savings                      |
| Formal/differential            | Worktrees 175, guards 27, differential adapter 1,107. Models unchanged, test adapter additions excluded from production budgets                                                  |

### Reproducing the measurements

Run in the owned Pi checkout. Set `agentsh` to the read-only AgentSH checkout. Fixed SHAs avoid
branch movement. `wc` counts full files. `rg` locates semantic boundaries. The region helper counts
inclusive physical slices without treating them as wholly removable.

```sh
pi=8c85f94970109e5b6113be184e53530d23cb2388
ag=b2902a9e9264440f6072bd2fd8831263fe34fbe5
agentsh=/home/theo/Workspace/agentsh
for p in shared/subagent-worktrees.ts shared/worktree-lock.ts \
  shared/worktree-physical-identity.ts shared/worktree-completion-host.ts \
  shared/worktree-completion.ts shared/worktree-reap.ts shared/merged-worktree-reap.ts \
  workflows/worktree/git.ts workflows/worktree/removal-preview.ts; do
  printf '%s ' "$p"
  git show "$pi:$p" | wc -l
done
for p in internal/session/manager.go internal/session/execution.go \
  internal/session/checkpoint.go internal/workspace/shadow/shadow_linux.go; do
  printf '%s ' "$p"
  git -C "$agentsh" show "$ag:$p" | wc -l
done
git show "$pi:shared/subagent-worktrees.ts" | rg -n '^(export |async function|function )'
git show "$pi:shared/worktree-completion-host.ts" | rg -n 'inspect|remove|delete|digest'
git -C "$agentsh" show "$ag:internal/session/execution.go" | rg -n 'Lease|Admission|Active'
region() {
  git show "$pi:$1" | awk -v lo="$2" -v hi="$3" 'NR >= lo && NR <= hi' | wc -l
}
region shared/subagent-worktrees.ts 306 484
# Repeat region with each inclusive slice below and sum within its area.
```

The candidate table is an accounting partition, not a proposed patch. It deliberately includes mixed
decision/host regions so the retention discount is visible. No slice is credited in two areas. Other
source outside these slices has zero removal credit. Each size was recomputed from fixed-SHA
`git show` output, not inferred from desired savings.

| Area       | Exact candidate slices                                                                                      | Measured size | Retained discount estimate | Removal estimate |
| ---------- | ----------------------------------------------------------------------------------------------------------- | ------------- | -------------------------- | ---------------- |
| Registry   | `subagent-worktrees.ts` 35–172, 306–484, 645–679                                                            | 352           | 2–102                      | 250–350          |
| Locks      | `subagent-worktrees.ts` 508–644 and `worktree-lock.ts` 1–146                                                | 283           | 53–123                     | 160–230          |
| Provision  | `subagent-worktrees.ts` 196–305, 680–786, 846–874, 898–987, 1015–1084, 1121–1649 and physical identity 1–73 | 1,008         | 258–458                    | 550–750          |
| Completion | Host 44–98, 173–245, 246–418, 419–458, 459–665, 668–725 and driver 93–142                                   | 656           | 116–256                    | 400–540          |
| Reap       | Driver 171–244, 326–435, 497–519 and merged host 1–123                                                      | 330           | 150–230                    | 100–180          |
| Manual     | Git 53–164, 193–305, 327–563, 652–722, 807–897 and preview 1–144                                            | 768           | 168–368                    | 400–600          |

Unqualified paths here are the matching files in the inventory above. Retention discounts are
judgments, not measured deletions. Registry retains release/prune/validation decisions. Locks retain
shared owner evidence and policy-facing coordination. Provision retains naming, preflight and
attachment admission. Completion retains safety/permission and reducer dispatch. Reap retains
planner/merge decision assembly. Manual retains policy and presentation. Some validation types may
remain as transport types. Compiled parity work must replace these discounts with actual diffs.

### Addition assumptions

The Go budgets below are calculated from measured candidate size C times a speculative port factor,
plus an explicit unmeasured integration allowance. Factors reflect different language/type/error
handling costs and retained Pi decisions, not a measured Go port. Round endpoints to the published
budgets. The new infrastructure row has no existing deletion candidate.

| Area               | Go port factor times C | New integration allowance                           | Pi adapter budget derivation                  |
| ------------------ | ---------------------- | --------------------------------------------------- | --------------------------------------------- |
| Registry           | 1.1–1.6 × 352          | 110–240 for generations/import                      | 5 call shapes × 12–20 plus 40–80 shared types |
| Locks              | 1.2–1.6 × 283          | 310–600 for shared reservations/helper fencing      | 2 call shapes × 10–20 plus 20–40 types        |
| Provision          | 0.7–1.0 × 1,008        | 94–192 for typed effect/receipt wiring              | 6 call shapes × 15–25 plus 60–90 types        |
| Completion         | 0.7–1.0 × 656          | 90–194 for live challenge/effect wiring             | 5 call shapes × 16–24 plus 60–100 types       |
| Reap               | 0.4–0.7 × 330          | 48–89 for scoped effects                            | 3 call shapes × 10–20 plus 40–70 types        |
| Manual             | 0.7–1.0 × 768          | 112–232 for preview/consent transport               | 5 call shapes × 14–24 plus 60–100 types       |
| New infrastructure | No port credit         | 700–1,200 for host auth/activity/transport/recovery | 4 call shapes × 20–35 plus 80–120 types       |

Call-shape counts are proposed adapter groupings, not measured endpoint counts. They separate
registry transitions, lock admission, provisioning phases, completion effects, reap scopes and
manual preview/effects. The new infrastructure allowance includes service bootstrap/authentication,
restart activity reconstruction and request protocol recovery. These unimplemented allowances are
uncertain engineering budgets. Source measurement cannot establish their eventual size.

Non-overlapping area budgets follow. Pi additions include replacement adapters/types. Go additions
include handlers, types, error paths and integration glue. Tests/docs are excluded from both columns
and must be budgeted separately. Shared process-owner utilities may have other callers, so their
whole-file deletion is not credited.

| Area                                                        | Pi removed estimate | Pi added estimate | AgentSH added estimate |
| ----------------------------------------------------------- | ------------------- | ----------------- | ---------------------- |
| Registry schema/private IO/import client                    | 250–350             | 100–180           | 500–800                |
| Allocation, local/shared locks and surviving-effect fencing | 160–230             | 40–80             | 650–1,050              |
| Provision Git/snapshot/physical mechanics                   | 550–750             | 150–240           | 800–1,200              |
| Completion host scanner/inventory/history/effects           | 400–540             | 140–220           | 550–850                |
| Reap/merged host effect and observation glue                | 100–180             | 70–130            | 180–320                |
| Manual Git loss/admin mechanics                             | 400–600             | 130–220           | 650–1,000              |
| New host auth, durable activity, request transport/recovery | 0                   | 160–260           | 700–1,200              |
| Total                                                       | 1,860–2,650         | 790–1,330         | 4,030–6,420            |

Method assigns registry validation/persistence/prune mechanics once, lock/queue regions once, then
remaining capture/provision regions minus naming/settings/decision calls. Completion estimates
exclude Pi safety/permission and reducer policy. Reap credits only host glue, not nested planner or
merge decisions. Manual estimates discount UI helpers and keep decision reducers. Go scales these
same obligations plus new crash fencing, import, auth and durable activity infrastructure. Shadow
publication/review patterns may reduce new helpers, but their different payload and lifecycle
prevent counting entire existing modules as reusable. Estimates are low confidence until a compiled
slice measures handlers and port fidelity.

Shared-scope owner proof/reservations cannot simply disappear. Their retained coordination lowers Pi
removal credit and adds a separate Go port/integration allowance in the lock row. Develop auth,
background-lane and materialized-root primitives are useful seams, not measured deletions.

Independent extrema imply roughly 530–1,860 fewer Pi production lines, but about 2,170–5,890 more
production lines across both repositories. These are not measured results or a promised net saving.
The rationale is one host resource owner and less Pi host plumbing, not fewer total safety checks.
#766's negative consolidation result remains valid. Do not sum these budgets with that prototype's
savings or the review's overlapping in-place alternatives.

## Incremental working migration

1. Freeze parity fixtures and add the same-trace backend seam without changing models or runtime
   behavior. Establish inventory, diagnostic and guard-order baselines.
2. Add the singleton host service and authenticated read-only observation API. Shadow-compare facts
   against Pi without granting write authority. Test scanner and NFS parity.
3. Implement record/import, activity recovery and effect-helper fencing behind a disabled
   capability. Prove crash/concurrency behavior before enabling Git mutation. No per-session writer
   shortcut.
4. Exercise a complete provisioning/release/resume slice on disposable repositories. Keep policy in
   Pi. Measure actual deletions/additions and reject permission or data-loss drift.
5. Add completion and reap effects with separate journals/receipts and existing TS decisions.
   Validate nested/borrowed/root retention and exact Goal/PR retry behavior through live Pi guards.
6. Add manual preview/removal and exact administrative prune transport. Preserve both confirmation
   surfaces and loss digests. Until parity passes, leave an installation wholly on its old backend.
7. Quiesce and import an entire installation using the guarded cutover above. Do not split one
   registry's live writers between Go and TS. Enable required-AgentSH worker mode only after all
   operations needed by that installation are supported. Retain recovery/export evidence.
8. Remove only measured obsolete Pi mechanics after differential, crash and manual parity gates
   pass. Keep old compatibility fixtures and unchanged formal specifications. Review both repos
   independently before any later publication or deployment.

## Risks and limits

The main risks are accidentally duplicating policy in Go, treating partial telemetry as complete,
losing a child fence on service death, stale Pi authorization across an RPC wait, ambiguous import,
and Go/JS byte/stat/time fingerprint differences. Golden legacy vectors, exact guard-order tests,
live challenges, hard-crash tests and conservative refusal address these risks without pretending
all effects are transactional. Availability now depends on the host service. Unknown restart state
may require operator review rather than automatic progress. One-host assignment is an operational
constraint per worktree, not a ban on different hosts sharing a repo/root. Shared flock plus durable
owner evidence is required on those scopes. Lease expiry and noncooperating NFS writers remain
limits, not reasons to weaken G04 or G07.

The same-UID boundary remains cooperative provenance and revalidation, not defense against a user
maliciously editing private state. External Git/editor races and scanner visibility limits remain.
No runtime code, Go prototype, real NFS run or migration has been tested by this document. Only
source/issue inspection, counts and document validation are claimed. Coordinator boundary review and
document review are required before publication.

Document validation passed with targeted `nix fmt -- docs/agentsh-worktree-resources.md`, a second
`--no-cache --fail-on-change` pass, `python3 nix/line-length.py` on this file and
`git diff --check`. A structural check found each G01–G32 row exactly once and recomputed budget
column totals. Full `nix fmt` encountered an existing 105-character line at
`nix/pi-claude-bridge/default.nix:34`. Its unrelated test formatting was restored. No implementation
or lifecycle verification was run because only this design document changes.
