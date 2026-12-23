# Worktree and Goal

Copied from the MIT-licensed `pi-worktree` and `pi-goal` packages in `narumiruna/pi-extensions` at
`012c08dc9c17f7ef4adaf92c6a5fe1d036653c7c`. Original notices are retained in `worktree/LICENSE` and
`goal/LICENSE`. The Git safety flows and Goal state machine are reused, with public Pi dialogs
replacing the terminal toolkit and a private session-scoped service for Paseo.

## Paseo

Open **Work** beside the composer. Goals and worktrees have their own tabs alongside Jobs and
Agents:

- **Work → Worktrees:** repository-grouped inventory of isolated branches, associated workers and
  changed-file counts. A workspace outside Git is treated as a container: discover child
  repositories up to two directory levels down, skipping hidden/dependency/build directories and
  directory symlinks. `.git` files and directories are recognized. Container views include clearly
  labeled, non-removable main checkouts; a single-repository view keeps the existing
  additional-worktree list. Session-owned repositories outside the workspace remain included.
  Discovery is cached for 30 seconds and bounded to 64 roots, 256 scanned directories and 4096
  entries; inventory is capped at 100 rows with bounded Git work. Partial failures/limits produce
  warnings without discarding readable repositories. No repository is initialized and no
  first-repository mutation target is silently chosen. Open uses an existing native workspace ID
  when available, otherwise explicitly creates a workspace in the parent project. Per-tree removal
  retains the candidate's exact confirmation and safeguards; it requires a reaped worker and a clean
  tree. The current Pi conversation stays in its original cwd. Manual create/prune flows remain
  available through `/worktree`.
- **Work → Goals:** the parent-session registry holds independent paused goals. Creating an entry
  saves metadata only, even while the parent is chatting. Explicit Start/Resume requires
  confirmation and delegates execution to an independent child using the named `coordinator` profile
  (default `gpt-6.1-sol:high`, provider/account inherited from the owner); Resume preserves the
  recorded model and instructions; it never starts the parent's singular Goal runtime. Each child
  runs the existing Goal engine and its own checklist/accounting. Dedicated executions use per-goal
  automatic-response and no-progress overrides, or the parent's configured defaults when blank. Both
  default to **unlimited**. Effective limits are shown in confirmation and installed in the child
  before activation; unrelated child preferences cannot change that confirmed policy. Pause must
  verify stopped execution before Clear can retain the entry as cleared history. A legacy parent
  goal is displayed separately and is not migrated.

Worktrees default to **ours**: managed worktrees created by the current Pi session through
`/worktree`, its Worktree controls, or isolated subagent launches. **Show all** restores the full
repository inventory; **Show ours** switches back. The selection is scoped to the current Pi
session. Creation records survive reload and normal commits/branch renames; removed or replaced
directories are not attributed to the old creation. A worktree retained after later subagent setup
fails still belongs to its creating session. This is display attribution, not permission to remove a
tree or resume a worker. Tracking begins with this version: older worktrees without creation
identities and arbitrary shell-created worktrees remain available under Show all.

The coordinated bridge adds **By Goal | This session | All worktrees**, keeping **This session** as
the default and preserving the two repository views' existing scopes. Inventory may additionally
include coordinator-descendant repositories for **By Goal**. Optional `goalScopeSessionId` and
`worktreeGoal:{sessionId,id,text}` are presentation provenance only: physical recorded ownership is
joined to the current session's saved coordinator task IDs through bounded private, nonce-verified
worker/session ancestry (including retained resumed attempts). Names, branch strings and path
similarity never establish Goal association. Unassociated or legacy session trees stay visible in
**Unassigned** after all Goal groups; unverifiable descendants cannot acquire session scope. These
fields do not adopt ownership or alter lifecycle, completion, removal or execution checks. Upgrade
producer and strict bridge schemas together.

Existing sessions need `/reload` after installation. No Goal is created merely by loading the
extension or opening the panel. `/worktree` and the candidate's direct `/goal` commands remain
available; terminal menus use public Pi dialogs instead of pi-tui-kit.

## Explicit owned-worktree completion

The owning coordinator session can explicitly record its model judgment with
`/worktree complete <task-id> <rationale>` and separately request confirmed cleanup with
`/worktree cleanup <task-id>`. The existing session-bound workflow service also exposes
`worktree.complete` (`taskId`, `reason`) and `worktree.cleanup` (`taskId`); no native UI changes are
required. Completion is auditable and never inferred from a PR, CI, worker exit or clean Git status.
Cleanup is limited to verified harness-created ownership and blocks on active users/agents, retained
evidence, explicit retention, remaining files (including ignored files), changed branches or reused
paths. Missing active-user evidence fails closed. See
[completion protocol, safety details and offline tests](../docs/worktree-completion.md).

## Goal management storage

Taskwarrior 3 is the only saved-Goal store. It is a CLI, not a daemon. Configure its dedicated local
database with the Home Manager option below.

```nix
programs.pi.extensions.workflows.goals.taskData = "/scratch/theo/pi-goals";
```

The dedicated database is separate from personal tasks. The default is
`/var/tmp/pi-goals-UID/taskwarrior`. Use durable local storage and back it up. NFS paths, including
symlink targets, are refused before database creation. Never share SQLite over NFS. Sharing across
hosts would require Taskwarrior sync and is not configured here.

Each task records its owner session. The existing Goal tools only show that session's saved Goals.
The shared registry and child run lifecycle are used for saved and current-session Goals.
Taskwarrior owns objective, brief, repository projects, priority, Goal dependencies, wait and
scheduled dates. UDAs retain budget, pi-auto preference, linked issue, PRs, bounded structured
GoalStory and run status. The first repository becomes the Taskwarrior project. Additional
repositories remain in the repos UDA. Checklist dependencies within one Goal remain separate from
dependencies between Goals.

Pi-auto Clear and human Forget recovery receipts stay in a private UDA on the same task. Forget uses
the existing cleared Goal and deleted Taskwarrior status. Its exact retained receipt removes that
Goal from the saved projection without purging its audit task or cleaning any resources. A restart
can retire only the matching committed intent. Missing or invalid receipts fail closed. Host PR
worktree cleanup rereads the owning service's locked Taskwarrior provenance. It requires the same
service and Goal revision, merged green host PR metadata and no pending launch or intent. This read
is not physical cleanup proof. The normal guarded worktree cleanup still makes that decision.

`goal_manage` saved create/update accepts an optional `management` object with `repos`, `priority`,
`depends` (Goal IDs), `wait`, `scheduled`, `piAuto` and `linkedIssue`. Dates use ISO 8601. These new
management fields require Taskwarrior. Creation remains paused. Only a separate explicitly
authorized Start or Resume can queue execution. If its dependencies or dates are not ready, the Goal
stays paused with a waiting reason. The owner session's Pi checks every five seconds while it is
open. It writes the run ID under the database lock before launching the shared run interface. There
is no daemon or main-Pi election. Closing Pi leaves queued items waiting until that session is
reopened. Editing scheduling cancels pending start authorization.

Run checkpoints stay in local harness files under `TASKDATA/runs`. New session entries contain only
small immutable `goal-run-checkpoint` references, not `goal-state` or accounting snapshots. The read
projection preserves branch navigation and session forks and restores the shared run lifecycle.

Paseo management fields are negotiated independently for each request with
`clientCapabilities.goalManagementV1`. Without that capability, snapshots keep the legacy strict
schema. Updated bridge clients can show and edit repository, priority, inter-Goal dependency, wait,
scheduled, linked-issue and pi-auto fields, and distinguish queued starts from claimed runs. Saved
Goal briefs remain editable. The bridge management section starts collapsed.

## Delegated registry protocol

`capabilities.delegatedGoals` advertises the version-1 `delegatedGoals` snapshot (`revision`,
`entries`). `capabilities.delegatedGoalExecution` separately requires a session-bound child executor
whose live `executionAvailable()` preflight confirms required tools and execution policy; mere
executor-object presence is not sufficient. Start/Resume rechecks this after confirmation. Saving
paused metadata does not require execution availability. Actions use
`goals.create/start/pause/resume/edit/limits/clear/add_task/tasks/answer`. Create requires
`expectedGoalId:null` and optionally `expectedRegistryRevision`; existing entries require exact
`expectedGoalId` and `expectedEntryRevision`, except live `goals.limits` uses
`expectedPolicyRevision` so usage-only observations do not stale its editor. Requests share
serialization and idempotency guards with the workflow service. Stable task IDs survive child
attempts; child/group/attempt identities are checked on every operation. Edits omit `tokenBudget` to
retain it, or pass `null` to remove an explicit cap; create omits it for unlimited.

The parent can explicitly complete a stopped (paused, blocked or limited) delegated goal without
launching or resuming its child using authenticated `goals.complete`. It requires the exact
goal/revision, fresh `user_authorized:true`, and a nonempty verification summary (maximum 4,000
characters; contradictory summaries reject). Existing completed tasks are retained. For work
verified directly by the parent after stopping the coordinator, `taskEvidence:[{taskId,evidence}]`
can atomically reconcile existing task IDs to completed; every unfinished task needs its own
explicit evidence (maximum 1,000 UTF-8 bytes each, 48 KiB total request). This does not add/remove
tasks or silently complete a checklist. Open blockers/pending questions reject completion. So do
recorded PRs that are not all merged with green CI: the saved-goal service runs
`forge-pr check --ci-green` for each and the registry refuses any other verdict; only the Work tab's
user override skips this. A linked child's exact stopped execution must be authoritatively verified;
cached paused metadata is insufficient. Failed validation, stop proof or persistence leaves the
checklist and lifecycle unchanged. The completion summary, evidence and parent provenance are
retained in history; child identity and recorded usage remain historical, not rewritten as a
worker-delivery claim. Terminal goals cannot be resurrected by old child observations. This is a
metadata-only action, not permission to execute, answer a human or start a model turn. The existing
authenticated bridge operator transport forwards this action without changing the
snapshot/capability schema or requiring a new UI control.

```json
{
  "operation": "start",
  "action": "goals.complete",
  "sessionId": "<owner>",
  "serviceEpoch": "<current>",
  "requestId": "<unique>",
  "expectedGoalId": "<goal>",
  "expectedEntryRevision": 24,
  "user_authorized": true,
  "summary": "Verified delivery with passing Nix checks and inspected live artifacts.",
  "taskEvidence": [
    {
      "taskId": "<existing-task>",
      "evidence": "Inspected the passing regression results and deployed live proof."
    }
  ]
}
```

Goal control snapshots do not wait for cold worktree ownership or repository discovery.
Worktree/completion presentation uses a single-flight cache refreshed on a later I/O turn, with a
two-second discovery budget and cooperative scan yields. Initial data is loading; expired or
incomplete scans disclose partial/unavailable results while retaining usable cached rows. Workspace
changes and disposal cancel the old scan and reject late publication. Actual worktree
completion/removal still performs its existing fresh ownership, activity, file and branch checks;
presentation caches never authorize mutations.

Saved metadata is separate from parent messages and singular `goal-state`, keyed to the parent
session in the dedicated Taskwarrior database. Completed and cleared entries are retained.
Cross-process mutations first persist a pending-intent journal; it can retain intents for multiple
goals, and each uncertain delivery blocks mutations and new child execution only for its own goal
across reload. Deterministic execution preflight failures do not create an intent. A native launch
failure before the committed launch gate is certified as having no child execution effect; its
intent is cleared only after successful journal cleanup. Generic failures, failed cleanup and
uncertain delivery remain fenced to their affected goals. Unrelated goals can continue lifecycle
operations and observation without replacing another goal's intent. An interrupted Pause is
reconciled by authoritative observation: a proven stopped child updates the saved entry before its
intent is cleared, while a proven active child permits retrying that Pause. A child that can't be
observed but whose exact stop is proven settles the Pause as paused. Otherwise the refusal names why
its stop isn't proven and the coordinator job to cancel before pausing again. Pause waits for exact
stop proof with a bounded deadline. These paths never automatically relaunch or retry execution. The
service does not silently retry a failed launch or cancel active children when disposed/cleared.
Paused linked edits are metadata-only and never launch, prompt or journal a child mutation. New
executions use the saved Goal's stable ID and seed its recorded checklist/usage directly into the
existing engine; legacy executions retain their recorded Goal/progress lineage without rewriting
historical contracts. The next explicit confirmed Resume carries the current entry and synchronizes
its objective, explicit budget (including cap removal) and checklist into the existing paused child
engine before activation. Cached inactive child observations cannot overwrite those edits. Resume
rejects missing metadata rather than silently running stale scope.

Trusted dedicated workers opt into `workflows(pi, {delegatedChild:true})`, which installs only their
existing Goal engine and the internal structured lifecycle seam, not another parent registry. The
option passes a metadata-only restore policy into the existing lifecycle before startup restoration:
restored active goals become paused, pending waits/continuations are cancelled, and no active
contract or wait timer is installed before explicit authenticated Resume. No prompts are interpreted
as slash commands.

Each entry may also contain a bounded version-1 `story`. Timeline events come from registry
mutations and real child engine/checklist transitions. Activity records successful explicit
`notify_parent` updates, never arbitrary assistant text or inferred tool activity. Legacy goals have
no invented earlier history. Event IDs and timestamps survive refresh/reload; authenticated retained
completion can recover the child's recorded story.

Goal review metadata is additive and requires the matching bridge pin. `capabilities.goalReview`
gates explicit authenticated UI registration via `goals.reference`. Dedicated workers can also use
the optional `goal_reference` tool with their child goal/activation/revision and an idempotent
request ID. It is inherited only when the parent allows both `goal_reference` and `read`, and
profile/retained restrictions retain that narrowing. Its actual file read runs through
`ctx.executeTool("read", ...)` before hash registration, so read hooks and permission decisions
remain authoritative. The opened file must still match its pre-authorization
device/inode/size/mtime/ctime; changing or replacing a file during read authorization cannot
register different bytes. Receipts are stored before acknowledgement, survive unrelated task
revisions, reject conflicting request IDs, and fence retries after uncertain persistence until
authoritative restore. Root/nonmatching sessions, denied read, old runtimes without nested-read
support, stale activation/revision and unregistered preview IDs fail closed. A new helper does not
widen a restricted or retained worker's tool list. It records at most 16 immutable
source/deliverable references on the exact goal, task, child and attempt. Terminal outcomes remain
terminal when a review annotation is added. Local paths must be relative to the exact retained
native task workspace, with both parent and recorded child read policy enabled. Traversal, symlinks,
nonregular files, changed/deleted files and oversized content fail closed. Text is bounded to 32 KiB
UTF-8; PNG is bounded to 256 KiB and 16 million pixels. HTTPS links are never fetched by the
producer. Preview resolves only a registered ID and freezes file content by SHA-256; it never
accepts an arbitrary path, executes markup or launches a host application. Resume makes
prior-attempt references historical/nonactionable until explicitly registered for the new attempt.
The bridge can export a bounded user-requested JSON snapshot to the clipboard; no automatic repo
writes or global archive migration are introduced. `questionnaire` accepts up to eight explicit
`attachmentIds` from this worker's `goal_reference` results. The recorder creates immutable,
distinct question-bound references with the exact goal/task/child/attempt/worker epoch and generated
question ID. Preview also requires the actual question revision and epoch; an attachment cannot be
borrowed by another question or opened through the generic reference route. Goal-local IDs stay in
the durable goal question and Goals review UI; the owner-human forwarding DTO contains the unchanged
questions/options without transferable local file IDs. Pending attachment references are protected
during bounded merge; historical eviction is explicit.

Story coverage marks actual record/byte-budget eviction, while absent legacy coverage stays unknown.
Per-entry observation health is a transient projection, not a lifecycle transition, checklist update
or persisted running claim. Failed observation cannot erase durable metadata or paused parent edits.
Saved `goal_manage` status also shows a transient `piAuto` projection for the requested Pi Auto
attempt, including inactive attempts. It contains the authenticated Draft ID, the time of the check
and Go's individual VM resource statuses. An initial Start obtains its Draft ID from the existing
checked session row or receipt, not a Resume hint. Refused inspection stays unknown. Displayed VM
rosters are limited to 1000 rows and 1024-character keys. Over-limit rosters stay unknown rather
than being truncated. A valid authenticated Draft ID remains separate. Summaries count Go statuses
without inferring running or stopped execution. List views show the last requested check with its
timestamp, or unknown. Workflow snapshot responses include the same optional projection. A snapshot
request can include `inspectGoalId` to refresh only that saved Goal before responding. It must name
a UUID in the owning session's registry. Omitting it performs no Go inspection. Listing, ordinary
refresh and controls do not inspect every retained Goal. Logical pause, wrapper exit, reap, missing
paths and receipt flags do not imply a physically stopped VM. These diagnostics never authorize
lifecycle, completion or cleanup actions and are not saved. Engine-owned blocker/wake/deadline
diagnostics are projected separately from task statuses and execution ownership. Optional authored
questionnaire background and recommendation remain display context: nothing is selected or submitted
automatically.

`capabilities.goalPlanning` gates the parent-owned advisory planning surface. `goals.dependencies`
accepts explicit same-goal task IDs and `waitsFor`; self, duplicate, foreign and cyclic edges are
rejected. It never schedules or changes a task/goal lifecycle. `goals.blocker.add` records a bounded
reason, evidence and optional existing task ID; `goals.blocker.clear` addresses the exact durable
blocker ID and retains original evidence plus clear time/history. Both use the existing
authenticated owner, expected goal/entry revision and request-ID lane, not a new model consent path.
Real task removal prunes invalid advisory edges while preserving historical blocker evidence.

These optional fields are accepted by the coordinated bridge schemas; older producers can omit them.
Publish producer and bridge pins together: older strict bridge consumers must not receive newly
emitted metadata. No change requires a native host SDK update. The footer remains exactly the
existing Goal tick/square contract.

Questions reuse the existing `questionnaire` tool and typed worker-interaction format when the
parent/profile allow that optional tool. The dedicated worker keeps the actual pending tool promise
and durably records its request and answer. `goals.answer` requires the goal/entry revision,
question ID/revision, worker epoch, typed answer and idempotent request ID; the private executor
rechecks the exact child binding. Closing the panel does not cancel questions. Aborts and worker
restoration cancel pending requests rather than replaying them. This question-only service does not
intercept Permission Gate approvals, and answering never starts a new child or sends a synthetic
chat prompt. Graceful verified Pause cancels pending questionnaire waiters before the final stopped
receipt; answered receipts that raced Pause remain answered. The UI uses neutral pending-question
wording and never counts these records as top-level human escalations. Coordinator-first structured
guidance is owned by the separate [native guidance lane](../subagent/GUIDANCE.md): `notify_parent`
acceptance is still a notification receipt, not waiter resolution. The goal questionnaire recorder
now preserves its exact local waiter/history while forwarding through the selected owner-human
service, and records the real human receipt before resolving. Local answers, aborts and shutdown
cancel outstanding forwarding; late replies cannot overwrite a settled answer. Only the top-level
existing human questionnaire supplies preference answers; model guidance replies cannot approve them
or permissions.

Every saved Goal also retains a read-only `story.questionHistory` journal in Taskwarrior.
Questionnaire, structured guidance and legacy guidance notifications append asks and actual answers.
Events retain the authenticated asking worker, answering agent or user, route and timestamps.
Escalations link their upstream request and preserve the ultimate answering actor across forwarding.
Legacy prompt replies attach only when exactly one question is open for that child and worker epoch.
Ambiguous replies remain unattributed. Recording never changes routing or grants reply authority.
Saved Goal status and bridge snapshots expose the journal. Dedicated current Goal status exposes the
same events as `questionHistory`. Existing `story.questions` remains the inline questionnaire
surface. The target limits are 300 events and 256 KiB. Retention removes whole oldest answered
conversations and standalone unattributed replies only. Open questions can temporarily exceed those
limits. `coverage.questionHistoryTruncated` reports eviction. Child observations and later catalog
saves cannot resurrect evicted events or erase newer questions.

Offline deterministic checks (registry, real service with narrowly mocked legacy/inventory
dependencies, and child seam with an injected engine):

```sh
node --experimental-transform-types --test \
  workflows/delegated-goals.test.ts workflows/delegated-service.test.mjs \
  workflows/delegated-child.test.mjs workflows/delegated-restore.test.mjs
```

These tests do not launch Pi workers or call a model. They do not substitute for SDK/provider
integration verification.

Actual installed-Pi checks use an offline deterministic provider and temporary home, agent, session
and registry directories (no user credentials or sessions):

```sh
PI_DELEGATED_PARENT_RUNTIME_TEST=1 PI_TUI_TEST_PI=/nix/store/.../libexec/pi/pi \
  node workflows/delegated-parent-runtime.test.mjs
PI_DEDICATED_TEST_PI=/nix/store/.../libexec/pi/pi \
  node tests/dedicated-goals-runtime.mjs
```

Use an immutable **raw Pi executable**, not an AgentSH wrapper. Guarded execution also supports an
immutable Node/Bun interpreter running the immutable CLI declared by an authenticated Pi package
manifest; it never selects a runtime or CLI from PATH or `PI_SUBAGENT_BIN`. The first check creates
two paused entries during a real non-idle parent turn, with no executor or additional prompts. The
second exercises the actual parent service → registry → native executor → child Goal engine path:
denied tools, explicit confirmation, reload without automatic wake, same-task/new-attempt resume,
paused metadata synchronization, stale completion rejection, completion before the Start reply,
delivered bookkeeping, and owned-process exit recovery. It confirms inherited 7/5 defaults and an
independent 11/6 per-goal override, then exercises a real child questionnaire, stale-epoch
rejection, direct answer delivery, explicit activity and completion history. All inference is local
fixture code; it does not call a provider API. This test exercises the native unguarded launch path;
an actual guarded Permission Gate launch remains a separate integration check against an immutable
packaged candidate.

## One Goal domain, ordinary task execution

`shared/goal-model.ts` owns the common Goal record, construction, lifecycle/budget decisions,
checklist patching, accounting and control fingerprint. `shared/goal-checklist.ts` is the SDK-free
validation policy also re-exported by the progress transport. Current-session execution and
saved-catalog adapters consume these same rules. Existing session checkpoints and catalog DTOs
remain readable compatibility formats: no IDs, history, usage or uncertain-delivery journals are
rewritten merely by loading this version. The catalog stores ownership/linkage and observed state;
it does not run another continuation/accounting engine. Usage-only observations update the catalog
projection without advancing its control revision.

Saved Start uses the ordinary `TuiNativeManager` launch/group/task/worker pipeline and the
`coordinator` profile. An optional **private assigned-Goal binding** installs the same `GoalRuntime`
inside that worker and suppresses only the duplicate generic initial prompt. There is no separate
unregistered Goal process. Normal Agents inventory, tmux identity, active-task steering,
account/tool/permission selection and reap machinery remain authoritative. A verified accepted
`goal_complete` receipt and checklist produce the managed task's explicit delivery evidence;
ordinary task-outcome reporting cannot bypass Goal completion. Private Goal bindings/tokens never
enter public task inventory.

Pause settles the engine and cancels ordinary task execution without destroying partial work. Resume
may reuse the verified idle ordinary worker (same task/attempt, new Goal activation); a closed
worker uses the normal successor attempt and retained transcript. Stopped legacy unregistered Goal
tasks migrate into a real managed group on explicit Resume, preserving their
task/session/checklist/history and original Goal/progress aliases. New executions use the saved
Goal's own ID. Parent reload rebinds existing active managed tasks using exact
owner/group/task/child/attempt/private-manifest proof, without launching or prompting another model.
Missing, foreign or uncertain control/stop proof fails closed. Paused Goals are never automatically
resumed.

## Direct saved-Goal tool controls

`goal_manage` defaults to the existing **current** Goal engine. Use explicit `scope:"saved"` for the
owning parent's independent saved registry; this does not activate, replace or create a parent Goal
contract.

```json
{"scope":"saved","action":"list"}
{"scope":"saved","action":"create",
  "objective":"Fix coordinator visibility and lifecycle integration",
  "brief":"Preserve registration behavior and verify coordinator steering.",
  "steps":[{"text":"Verify normal task registration and steering","status":"pending"}]}
{"scope":"saved","action":"create","objective":"Update two repositories",
  "repos":["/workspace/project-a","/workspace/project-b"]}
{"scope":"saved","action":"status","goal_id":"<existing saved ID>"}
{"scope":"saved","action":"start","goal_id":"<existing saved ID>"}
{"scope":"saved","action":"pr","goal_id":"<existing saved ID>",
  "pr":"github.com/team/project-a#12"}
```

`repos` is optional on saved create/update. Omission selects only the Git root containing the owner
Pi cwd; if cwd is a container, give explicit canonical Git roots. No siblings are discovered. A
linked worker pins its exact roots; update cannot change that scope before Resume. Host `pr`
registration is accepted only for a stopped pi-auto Goal and runs fresh forge verification.

List returns up to 50 concise summaries with `next_offset` (`null` at the end); pass that offset for
another page. Create takes a concise objective, an optional plain-text `brief` of up to 4000
characters, optional `steps` with any valid task status, and PR references (pi-auto execution is
capped at 32). The brief is stored with the saved Goal and supplied to its coordinator as
user-provided task data. Current Goals use `goal_reference` instead. Briefs appear in expanded tool
results, not list summaries. Creation allocates fresh Goal/checklist IDs atomically and always saves
paused metadata; it never launches a model, activates the parent or requires an available child
executor. PR references are canonicalized and checked by the server before their metadata is
recorded. Saved create has no `start` field; a legacy `start` input is rejected without creating a
Goal. The successful response says the Goal is paused and directs a separate `action:"start"` call.
Supplied task IDs reject. Status returns the saved revision, checklist, limits, repository scope,
host PRs/checks, child binding and optional brief. `start` requires an unstarted paused entry;
`resume` retains the linked backend, executable, task and repository scope while advancing its
attempt. `pause`, `clear` and stopped `complete` take only `goal_id`. Complete also requires
`summary`; `task_evidence:[{task_id,evidence}]` reconciles verified existing tasks through the same
parent-completion checks described above. Active/uncertain execution, unanswered questions and
unresolved blockers cannot be bypassed.

The model never supplies revisions, request IDs or authorization flags. The service remembers the
revision of each saved goal the model last saw (from list, status or its own calls) and rejects a
mutation if the goal changed since; the error shows the new state, so a deliberate retry goes
through. The tool call ID is the registry request ID, and the current registry/entry revisions fill
the registry's own fences.

Mutations require a new user instruction, not automatic continuation. They reuse the existing
serialized/idempotent registry, durable intent and native child executor, including execution
availability, inherited account/model restrictions, stop proofs and context/limit fences. A pending
workflow/permission operation blocks mutations. Dedicated children cannot use saved-scope controls.
`steps` is saved create-only. Saved `update` accepts an optional objective and brief replacement,
checklist edits and removals, and an unlinked Goal's explicit repository roots. Omit `objective` or
`brief` to preserve them. Pass an empty brief to clear it. Active contract changes are applied
without pausing, and the running coordinator receives a steer message with the changed contract.
Paused Goals read the updated contract on Resume. Repository scope cannot change once linked. A
token budget update must be sent separately and uses the revision-fenced limits route without
resetting cumulative usage. Saved `update` cannot change status or lifecycle. Native/Paseo UI
Start/Resume keeps its existing confirmation flow. The network protocol and capability schemas are
unchanged. Neither deployment nor inspection automatically starts a saved Goal.

### Edit a saved checklist in place

Use `goal_manage` with `scope:"saved", action:"update"` and the `goal_id`. This metadata-only
operation works on nonterminal entries, including active Goals, paused unassigned drafts and paused
linked children. It never starts/resumes/completes a Goal, assigns a child or changes existing task
statuses. Task-only changes preserve the policy revision. Brief replacements update it. Active
coordinators receive the update through the existing parent prompt path. Terminal entries reject the
operation. Dedicated children cannot edit their parent's saved registry.

```json
{
  "scope": "saved",
  "action": "update",
  "goal_id": "<saved-goal-id>",
  "task_edits": [
    { "id": "<existing-task>", "text": "Implement and verify the requested outcome" },
    {
      "text": "Create isolated worktrees before editing",
      "before_task_id": "<first-existing-task>"
    },
    { "id": "<existing-task-to-move>", "before_task_id": null }
  ]
}
```

`task_edits` are applied in order, atomically:

- Supply an existing `id` to edit its text and/or position. Existing IDs and statuses remain
  unchanged; omit `text` for a move-only edit.
- Omit `id` to insert a new task with required `text`, a generated ID and `pending` status.
- Omit `before_task_id` to keep an existing task's position (new tasks append). Supply the ID of an
  existing retained task to place the edited/new task before it; `null` places it at the end. Insert
  before the current first task to add a prerequisite first. Newly allocated IDs become available in
  the response, not as client-invented batch references.
- Omitted tasks remain untouched. Removal requires explicit `remove_task_ids:["<existing-id>"]`
  after a user scope change; omission or an empty array never clears the checklist. Removing tasks
  prunes advisory dependency edges, not historical blocker evidence.

Unknown fields, attempted status changes, duplicate/foreign IDs, duplicate normalized descriptions,
removed/self/foreign placement targets, edit/remove overlap, empty mutations and oversized
checklists reject the entire batch without persistence or child calls. Goal identity, lifecycle,
summary, waiting state, usage, child binding and unrelated entries remain intact. Existing MR and
explicit user merge-confirmation requirements are ordinary retained tasks:
editing/inserting/reordering other tasks does not satisfy or remove them. Next explicit confirmed
Resume synchronizes the edited checklist into the retained paused child; edits alone do not
authorize it.

The private authenticated workflow service exposes the same operation as `goals.tasks` with
`taskEdits` and `removeTaskIds`, exact `expectedGoalId`/`expectedEntryRevision`, and its existing
session/service-epoch/request fences. No native/Paseo UI change is required. Retries with the
identical request and payload are idempotent within the loaded registry; changed payloads conflict.
After reload, an already-applied request has a stale revision and fails closed rather than inserting
another task: inspect status and do not blindly retry with a new revision/request ID.

Fixture-only regressions:

```sh
node --experimental-transform-types --test \
  workflows/saved-goal-tasks.test.ts workflows/delegated-service.test.mjs
```

Real offline Pi tool/schema regression:
`node tests/saved-goal-checklist-runtime.mjs <installed-pi-package-directory>`. Neither touches
active user Goals.

## Existing per-child/terminal Goal engine: model-managed goals and tasks

`update_progress` and `goal_manage` use one authoritative goal record and mutation service.
Objectives are one plain outcome sentence at a glance (at most 200 characters); detailed
instructions belong in a goal_reference brief or in that record's tasks. **Creation authorizes
autonomous continuation by default**, with configured limits; `start:false` creates a paused draft.
Existing goals—including paused goals—must be explicitly cleared or successfully completed before
another is created. Creation cannot bypass pending permissions, another workflow, or native
dedicated-child ownership. Tool-driven activation binds the current run rather than recursively
submitting a prompt.

Current-goal `goal_manage status` is read-only and returns the goal's `id`, `revision`, tasks and
limits. Create the current goal with `update_progress action:create` (optional `steps` and `start`;
optional `token_budget` is an explicit cap). `goal_manage create` only creates saved goals.
Current-goal tools take no goal IDs: they act on the session's current goal. The runtime remembers
the goal, activation and revision the model last saw, from the per-turn `Current goal data` context
or its own successful calls, and rejects a call if any of them changed since; the error shows the
new state, which counts as seen, so a deliberate retry goes through. Pause/resume/clear/complete and
objective/scope updates additionally need a new user instruction: automatic Goal turns cannot reset
limits, replace a goal or resume themselves. Task-only updates never resume a stopped goal. Omitted
token budgets on creation mean unlimited; omitted budgets on updates preserve the current policy.

When the user explicitly asks to complete a **paused** goal whose outcome is already verified, use
`goal_manage action:complete` directly—do not resume it or create an active Goal contract merely to
complete it. Supply a nonempty verification summary:

```json
{
  "action": "complete",
  "summary": "Verified the outcome and all required tasks with passing tests and inspected results."
}
```

Every required task must already be `completed`; missing, contradictory or oversized summaries and
stale/foreign controls are rejected. This action accepts paused goals only, not active, blocked or
terminal states. It archives the real summary and checklist, preserves usage recorded before pause,
clears the current goal and its continuation/wait state, and terminates without starting a model
turn or acquiring autonomous execution authority. Dedicated children still cannot mutate
`goal_manage` lifecycle state. Active autonomous completion remains `goal_complete` with its
existing active-contract/ownership safeguards.

### Goal tool transcript presentation

Pi renders calls as `Goal manage <action>` (or `Goal manage saved <action>` for catalog controls)
(no raw arguments). Successful results with an objective render `Objective: <objective>`, including
expanded views. Status reads, updates and saved-goal actions add one line with the goal's state and
tasks done, such as `Paused. 1 of 2 tasks done.` A saved list shows the count of goals and one short
row per goal. Raw JSON is never shown to the user. Quotation marks, punctuation and newlines are
objective data, not parsed from the control prose. Errors and results without an objective retain
their diagnostic text. The full model-facing `content`, existing structured Goal/task data,
authorization and termination behavior are unchanged.

Native/Paseo transcript adapters must opt into the same presentation; Pi's
`renderCall`/`renderResult` components do not run over RPC. Successful results now add
`details.presentation = { version: 1, tool: "goal_manage", action, objective?, goal?, goals? }`,
where `goal` and each of `goals` are `{ objective, status, waiting, tasksDone, taskCount }`
(including pause/clear, where canonical active state may already be gone). `goal/presentation.ts`
exports `goalManageTitle(args)` and `normalizeGoalManageDisplay(result, isError)` for adapters. The
latter returns `{ text, isError }`, prefers version-1 metadata, supports older
`details.goal.objective` results, and falls back to the original text for errors/missing objectives.
Never infer success from metadata or use the call's proposed objective as the result.

Consumer followup outside this repository: in the bridge/native tool-call normalization path,
recognize `goal_manage`, use the title helper and suppress its generic argument/schema preview; in
both live tool-result events and persisted-history replay, preserve `details.presentation` and the
actual tool error flag, then use the result helper's text as the entire normal/expanded visible
body. Hide generic JSON/details sections for successful objective-bearing results, but retain the
original content/details/error/control fields in machine/session storage. Pending calls can use the
action from call arguments; successful metadata carries it for result-only replay. No consumer
changes or deployment are performed here.

Offline renderer/contract regression: `node --test tests/goal-presentation.mjs`.

### Required tasks

Create atomically, allocating the goal and task IDs in one `goal-state` append:

```json
{
  "action": "create",
  "objective": "Verified outcome",
  "steps": [{ "text": "Implement and verify", "status": "pending" }]
}
```

Add `"start":false` for a draft. Updates apply to the current goal:

```json
{
  "action": "update",
  "steps": [{ "id": "<task-id>", "text": "Implement and verify", "status": "completed" }]
}
```

Omitted tasks remain unchanged, including completed tasks. Missing task IDs create new tasks;
supplied IDs must belong to this goal. Use `remove_task_ids` only for an explicit user scope change
(dedicated children cannot remove parent-owned scope). An empty `steps` array does not clear the
checklist. The tool call ID is the request receipt in the goal-state record. An update is rejected
if the goal changed since the model last saw it.

Goal IDs stay stable across pause/resume and objective changes. A separate activation token fences
terminal tools, run ownership, queued prompts and callbacks inside the runtime; `goal_complete`,
`goal_wait` and `goal_blocked` take no IDs and are rejected when the goal, its activation or
revision changed since the model last saw it. Checklist updates alone never complete a goal;
explicit completion still requires verified outcome evidence and no unfinished tasks. UI task
additions remain paused/idle-only.

### Pull requests

A goal records the pull or merge requests it produced with `goal_pr({ pr: "host/owner/repo#12" })`
(or the PR URL; `remove: true` drops one). It uses `forge-pr` from the `git-forge` package.

- **Merge gate:** `goal_complete` runs `forge-pr check --ci-green` for every recorded PR and refuses
  to complete until all are merged with green CI. The parent's completion of a saved goal runs the
  same gate; only the user's Work-tab override skips it. A PR closed without merging is reported as
  a reason to call `goal_blocked`. Without `forge-pr`, a goal with PRs cannot complete.
- **Waiting:** while the goal waits, the runtime runs one `forge-pr watch` per open PR. Reviews,
  comments, pushes, CI results, merges and closes wake the goal with a `goal-pr-event` message and
  update the stored PR state. Watchers stop when the wait ends and restart after a reload.
- **Worktrees:** when a PR merges, the coordinator's worktree for its branch is completed with the
  reason `PR merged: <url>` and cleaned up with the usual safeguards.
- **Parent and Paseo:** a coordinator reports its PRs to the parent's saved goal (`prs`), which the
  Work → Goals tab shows. PR state changes don't change the goal's revision.

### Migration and compatibility

- Existing goal-linked scoped progress is copied losslessly into the goal record using only its
  explicit legacy `progressId`/ID association. Existing task IDs, text, statuses and completion are
  retained; missing legacy IDs receive deterministic IDs. No tasks are associated by matching text
  or timestamps.
- History/tree navigation invalidates the previous execution lease and restores only the selected
  branch's explicitly linked goal/tasks. Active goals are paused on navigation until explicit
  Resume; counters and stable identities are retained. A fresh activation token and monotonically
  fenced revision reject pre-navigation callbacks. Navigation does not merge tasks across branches
  or authorize replay.
- Unrelated standalone histories remain readable in history, but are never shown as a current
  checklist without an owning goal. New standalone writes (including omitted/null `goal_id` on
  updates) are rejected. Enabling Progress through Nix also includes its required Workflows backend.
  The progress widget, status and UI snapshots read the canonical goal tasks; legacy scoped writes
  cannot override a migrated record.
- `revision` is the optimistic task/control fence: task, objective/scope, lifecycle, activation and
  goal-policy changes advance it. A new request receipt also advances it, even for an empty/no-op
  task patch. Accounting-only checkpoints (tokens, time, iteration, safety counters and timestamps)
  persist in the same record without invalidating the revision the model last saw. The
  `Current goal data` context and `goal_manage status` show this revision and record it as seen.
  Limit editors separately use `policyRevision` to fence policy/activation changes without being
  invalidated by task-only or accounting updates.
- Bridge assigned-goal controls must send `expectedActivationId`; non-limit mutations also send
  `expectedGoalRevision`. `goal.limits` retains `expectedPolicyRevision`. Delegated `goals.limits`
  uses the entry's new `policyRevision` as `expectedPolicyRevision`, not its frequently changing
  `revision`. Service/worker epochs and exact child identity checks remain required. Old clients
  fail closed and need a compatible bridge update.
- Model/tool callers must migrate to the new action/request/revision contract. Dedicated-child
  controls propagate activation tokens and still require authenticated parent ownership. No deployed
  session is restarted by this change.

## Observable waiting

`goal_wait` is idempotent while waiting: omit `resume_after_ms` to retain the exact existing
deadline, or explicitly supply it to replace the deadline from now. Results contain the current
reason, absolute deadline, `changed`, deadline disposition, actual wake semantics, and last recorded
wake. Reason text does **not** subscribe to a particular worker. Deadline delivery waits for an idle
boundary and has one bounded retry; repeating an unchanged wait does not re-arm exhausted delivery
retries.

`goal_manage status` includes current wait, last accepted wake, recorded blocker evidence, last
checklist change (not a heartbeat), and a bounded session-owned activity overview with actionable
IDs. Session ownership does not establish goal assignment. Provider failures/timeouts are reported
as unavailable; pending guidance means queued delivery, not every unanswered request. External wake
delivery still depends on harness enablement/admission. Agents should arrange completion/guidance
delivery and wait only when no independent parent work remains—not poll merely because workers are
active.

Installed-bundle verification:

```sh
PI_GOAL_TEST_SOURCE=/nix/store/...-pi-extension-bundle \
  node tests/goal-wait-runtime.mjs <installed-pi-package>
```

This exercises real Pi sessions with an offline scripted provider, without paid calls or changes to
user goals.

## Goal boundaries

For experimental VM setup, daily use and recovery, see [Pi Auto Goals](pi-auto-daily.md).

Both the automatic-response and no-progress limits default to **unlimited**. Nix exposes
`programs.pi.extensions.workflows.goal.continuationLimits.automaticTurns` and `.noProgressTurns`
(positive integers or `null` for unlimited). The experimental
`programs.pi.extensions.workflows.goal.experimental.piAutoCoordinator` selector defaults to `false`
and affects new saved coordinator Goal attempts only. Each saved Goal pins its backend, immutable
wrapper executable and exact repository roots; Resume, reload and completion never reselect them
from mutable settings. Repository scope defaults only to the Git root containing the owner Pi cwd. A
container cwd requires an explicit `repos` list on saved Goal create/update; sibling repositories
are never discovered or added automatically. Scope roots are canonical, distinct, non-overlapping
Git roots (maximum 32), and cannot change once a child attempt is linked. The resolved coordinator
role prompt is retained. Pi-auto uses its VM workspaces rather than creating an unused automatic
native host worktree; an explicit additional host-worktree request is rejected.

Pi-auto command authority requires an authenticated live sandbox transport bound to the exact owned
`pi-microvm` Draft, private Goal receipt and retained worker identity. Environment markers alone do
not grant it. Native parent guard toggles do not change the VM's unattended policy, and native
workers keep their existing guard authority requirements.

The unattended denial budget belongs to the saved Goal, not a Draft. Each fresh pi-auto Draft starts
with the saved total, consecutive and stopped values. Only trusted host audit changes update those
fields. Draft-local audit cursors restart for each new audit file. A stopped Goal remains stopped
across Resume. No Goal reset action is available.

A pi-auto worker cannot use the host forge tool, register PRs or complete its Goal. At publication
handoff it calls `notify_parent` with `requires_guidance:true`, then calls `goal_wait` alone. The
owner pauses the saved Goal; exact settlement and wrapper shutdown seal the Draft before the owner
uses normal supervised Pi Auto Apply, then ordinary host Git/forge publication. The owner registers
each published PR with saved `goal_manage action:"pr"`; only host-side forge verification is
accepted. Main-host watchers update the ordinary saved Goal `prs`/`checks` snapshots and deliver PR
events to the owner session without resuming the guest. The wrapper's fresh status and cleanup
proof, exited worker identity, registered PR heads matching applied result commits, merged green CI,
and fresh parent completion authorization all remain required. Create-time PR obligations are
retained and freshly checked even when independent of the Draft's output. Every changed output
repository must have exact coverage using fresh host forge heads (pi-auto maximum 32 PRs; native
50). Host-owned root, native/foreground descendant worktrees and borrower bindings must actually be
cleaned up through the ordinary guarded controls; VM volume deletion alone is not proof of their
removal. The human-only completion override skips outcome/publication checks, never these exact
worker, VM, artifact, helper or host-worktree cleanup gates. Work → Goals exposes both limits on
creation/edit; blank inherits the effective configured default and clearing a saved override
restores inheritance. No token budget is applied unless the user explicitly supplies one with
`/goal --tokens` or `goal_manage.token_budget`; explicit budgets are positive integers capped at one
million. Manual settings in `<getAgentDir()>/pi-goal.json` can change the response/no-progress
limits, and the confirmation shows the effective values. Trusted-extension managed-run RPC remains
disabled by default.

Goal uses the session's selected model, thinking, active tools and existing permission policy. It
does not switch models or bypass the idle guard. Starting/updating/resuming requires Pi to be idle
in the native controls; Pause can stop an active Goal turn. Continuation uses the copied
settled-boundary dispatcher, separate activation tokens, usage accounting, waits and circuit
breakers. Automatic continuations are hidden custom messages, not user chat messages. User input
interrupts an active wait before model work; it never resumes an explicitly paused goal. Delivered
non-Goal custom messages (including admitted completion/guidance), explicit Resume, or an optional
safety deadline can also wake a wait. Routine progress does not wake the model. Autonomous finishing
requires the copied `goal_complete` evidence contract; explicit user-requested completion of a
verified paused goal uses `goal_manage complete` as described above. Ordinary text does not count as
completion.

These are not dollar caps. The final request can exceed a token budget and may complete the goal in
that same response; otherwise exhaustion stops continuation. Initial/manual tool loops, compaction
and independent delegated work are not bounded by the automatic-response count. Parent-session token
accounting does not impose a budget on independent child agents. Review the model and active tools
before enabling autonomy.

Canonical Goal state is persisted in the session. Reload restores paused/limited state without
silently resetting counters. Legacy goals carrying the old implicit 250,000-token default migrate to
unlimited; if they were stopped by that cap, they restore paused and require an explicit resume. New
explicit budgets are marked and preserved across reloads. A legacy 250,000 cap is treated as the old
implicit default because older state did not record whether it was explicitly requested. Cleared and
successfully completed goals are retained in session-backed History with distinct outcomes; a clear
is never recorded as successful completion. Legacy global state files are left untouched rather than
rewritten. The Goals panel uses the neutral History label for both outcomes. Accepted completion
state and its matching tool-result evidence are projected separately for the panel.

## Isolated subagent launches

Native Linux subagents accept
`worktree: { changes?: "include" | "exclude", base?: string, branch?: string }` on a single launch
or each parallel/chain item. Set `cwd` to the source repository (or a directory inside it). Clean
checkouts may use `worktree: {}`; the base defaults to the resolved HEAD commit. Any staged,
unstaged or untracked changes require an explicit include/exclude choice. Ignored files neither
trigger the choice nor get copied. New branches use a descriptive display name/name/task slug rather
than task IDs. `branch` requests an exact Git-ref-valid name; occupied branches/paths receive
readable numeric suffixes and foreign branches are never reused.

Include copies staged/unstaged binary patches and untracked files without stashing, committing or
modifying the source index/checkout. A dirty include requires HEAD as its base; unresolved merges,
unsafe index flags, dirty submodules and oversized snapshots are refused. Exclude uses only the
selected commit. Source changes during preparation fail closed. Each requested child gets its own
branch and working copy; chain steps do not inherit the previous step's files.

The worker starts in the new working copy, with an explicit instruction to keep edits there. This is
Git checkout isolation, not a broader filesystem sandbox; normal permission policy still applies.
Resume retains the same working copy. Completion and reap do not merge, remove the worktree or
delete its branch. Partial creation failures retain artifacts for inspection. Ownership is persisted
and removal refuses attached workers, including idle completed workers until they are reaped.
AgentSH-supervised and non-Linux worktree launches are rejected rather than silently using a shared
checkout.

## Worktree boundaries

The copied checks protect main/current, dirty/untracked, locked, index-flagged, submodule and unsafe
detached worktrees. Ignored files and administrative recovery pointers require their exact preview;
inventory and identity are rechecked before Git mutates anything. Branches are never deleted and
removal never uses force. Cancel does not roll back an already-applied Git change.

The native backend also checks for open Paseo agents using the selected worktree, including
subdirectories and symlink aliases, immediately before forwarding a removal confirmation. It fails
closed if the agent inventory is incomplete. This is not an atomic lock against unrelated
Git/process activity; keep other processes from modifying a worktree while removing it. Manual
workflow Git hooks still run with the host's normal permissions; automated subagent worktree
creation disables Git hooks.

Native Git mutation is refused if Pi or Goal becomes active while a preview is open. Native open
uses Paseo's workspace API, not session switching or a model prompt. The copied terminal Switch
action still uses Pi's public session replacement APIs and its context-preserving flow.

## Transport and tests

Controls bind agent/workspace, Pi session, bridge epoch, service epoch, operation ID, dialog ID and
unique request ID. Every confirmation is explicit; no dialog response or mutation is sent
automatically on render. Duplicate intent is idempotent; uncertain outcomes require fresh status
review and are never automatically retried. Session shutdown invalidates dialogs and cancels owned
Git work. Goal status remains readable while Git inventory refreshes independently.

Deterministic SDK tests: `node --test tests/workflows-sdk.mjs`. They exercise real Git and Pi's
actual tool/settlement pipeline with fake providers, including destructive-preview races,
completion, hard limits, cancellation and reopen. The bridge has compiled client/server/socket tests
and an open-agent removal guard test.

The opt-in `PI_WORKFLOWS_LIVE=1 node tests/workflows-live.mjs` creates a disposable local Paseo
workspace/Pi session and makes live Luna calls. It verifies native workspace opening, Git guards and
branch preservation, then a real Goal-generated/read-back artifact. It cleans up only its owned
resources and records evidence under ignored `plans/`. Native device visual/gesture review remains
separate.
