# Idle-context admission

This extension separates cold-context **decisions** from model routing. It never registers a
provider, wraps a provider stream, or intercepts private Pi internals.

## Policy

By default a warning is needed when the last successful model response on the active branch is at
least **30 minutes** old and context usage is at least **20%**. Tools, user input, failed/aborted
responses, summaries and cache-refresh usage do not reset that clock. The warning is a cache-expiry
heuristic, not a measured provider cache state or billing guarantee.

- A root user chooses **Cancel / Ignore / Compact**.
- A worker's **owning parent** chooses; the worker never opens its own questionnaire. Native TUI and
  native RPC-headless controllers use the same parent decision service.
- Without a usable user/parent channel, the request **stays pending**. Missing or disconnected UI is
  never approval, nor an automatic Cancel.
- `/idle-context` shows/resolves a pending root decision.
  `/idle-context ignore|compact|cancel [request-id]` is explicit user control. Worker commands
  cannot approve themselves.
- The remote preflight capability (`__piIdleContextPreflightV1`) exposes `ready`, `check(signal)`,
  read-only `pending`, request-bound `decide(id, choice)`, and
  `retainPrompt(payload, reason): boolean`. The payload is `{ text, images?, streamingBehavior? }`;
  retention records failure and never replays. A transport can signal
  `idle-context:decision-channel-ready` after attaching a decision channel; reconnect is not
  consent.

An accepted raw submission is consumed before asynchronous decision/compaction. Ignore replays its
exact text/images once without command/template expansion. Cancel discards it. One pending
submission is retained; a second is explicitly refused rather than overwriting the first. Pending
payloads are session custom entries and survive extension reload, but approvals do not: a fresh
decision is required. A durable `released` reservation precedes replay to avoid duplicate sends
after a crash. A crash between reservation and send may require explicit resubmission; it never
silently replays an uncertain request.

Model, thinking, routing/account, branch/fork/session changes cancel stale admission. Extension
shutdown on reload preserves the pending payload; other invalidations revoke it. External
cancellation revokes remote preflight. Old IDs/late callbacks cannot release a different request.

## Notification wakeups

`shared/quiet-state.ts` retains its existing completion/guidance queue, receipts, deduplication and
generation checks. It now requests admission **before** sending its existing model wake message. It
does not create a second wake queue or a second notification message. Ordinary completion/guidance
waits for busy work and queued messages to drain. Result reads, explicit Cancel and newer activity
can consume/supersede the exact pending revision. Reload restores queued notifications, never their
approval.

Producer-confirmed terminal completions, identity-bound child idle-decision controls, and validated
job/subagent guidance use **automatic compaction** when cold-context admission is needed. These
autonomous wakes do not ask the root user to choose Compact. Classification uses structured producer
metadata, never message text; every item in a batch must qualify. User submissions retain their
explicit choice. Notification admission waits for an existing submission decision to settle;
invalidation or failed compaction preserves the durable wake for retry rather than consuming it as
an explicit Cancel.

`notify_parent` model parameters cannot set idle-control metadata. The `subagent idle_decision`
operation continues to require owning parent, child ID, request ID and worker epoch. Automatic
admission does not grant permission approvals or bypass worker ownership checks.

## Compaction is separate

`session_before_compact` retains Pi's public native `compact()` algorithm with current account
routing and a configured cheap physical model. Warning context percentage does not govern cheap
summary selection: after the idle threshold, a configured cheap model handles native compaction.
Warm native compaction remains Pi-owned. Explicit Compact forces the cheap model regardless of
current idle threshold.

A request accepts the sole new compaction from its own `ctx.compact()` only when its completion
result matches the appended entry and the active branch remains safe. Summary authorship and
extension markers do not affect that check. Genuine compaction/preflight failures reject with an
error; intentional Cancel and unsafe branch/session changes remain cancellation. Held failures are
persisted as `failed`, reported as errors, and never auto-replayed.

`/idle-context recover [request-id]` restores only text to an empty editor; it never sends the
prompt. Without an ID it selects only the latest failed prompt. An explicit ID can also select a
released prompt, which may already have been delivered; verify before resending. Saved images and
delivery preferences remain in the record but are not reattached or restored. Summaries never
silently fall back to the expensive conversation model. Conversation model/thinking, instructions,
retained boundary, usage and cumulative file tracking are preserved. Branch summarization is a
different operation, not owned by this extension.

## Supported stock Pi boundary

Target: **unmodified stock Pi 1.4.0 / Node 24.21.0**.

This provides owned-submission and owned-notification admission, **not universal zero-paid-request
enforcement**. Stock `input` handles submissions; it is not a gate before each internal tool
follow-up/retry/direct call. Provider request hooks transform payloads and catch errors; they are
not fail-closed vetoes. Queued decisions may become stale before internal dispatch. Other
extensions' direct/nested calls and independently configured cache warming remain outside this
admission boundary. Cancellation cannot undo a request already sent.

Extension-origin inputs remain owned by their originating integration: the remote bridge must invoke
explicit preflight, while the one-shot replay does not re-enter its own decision. Worker
continuation, stream-stall notifications, deadline/context finalization and background `yield`
semantics remain separate and unchanged.

See [TESTING.md](TESTING.md) for deterministic offline checks and their limits.
