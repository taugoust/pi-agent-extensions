# Memory extension

Adapted from [`samfoy/pi-memory`](https://github.com/samfoy/pi-memory), upstream commit
`0d6339dc1cf2eb1667723c2d7a5a008c78db72c6`. See [`UPSTREAM.md`](./UPSTREAM.md) and
[`LICENSE`](./LICENSE) for provenance and attribution.

The extension only opens memory in a main interactive TUI session. It records no transcript history.
Automatic learning is enabled by default. After at least **10 new confirmed human turns**, it waits
for **30 seconds of continuous idle after `agent_settled`** before extracting candidates. Activity,
new input, agent starts, and human dialogs cancel the idle timer; busy sessions and queued messages
prevent automatic requests. Typed inputs observed from Pi's `input` event with
`source: "interactive"` and matched to a user-started run are eligible; accepted human prompts
submitted through the Paseo bridge are also eligible. Other extension inputs and notifications are
ignored. Worker, coordinator-worker, and headless sessions cannot learn. The extraction model is the
`cheap` tier on the session's provider by default, and is called through Pi's built-in model
registry.

`/memory learn` is the manual fallback, including when `autoLearn` is false. Both triggers use the
same bounded, cancellable extraction. Successful extraction consumes only its input snapshot,
preserving concurrent new inputs. Provider errors retain inputs for manual retry; automatic retry
requires 10 fresh human turns, so idle alone cannot cause a retry cost loop. The threshold rose from
3 to 10 to reduce extraction from one-off requests and favor durable preferences confirmed across
more conversation. Shutdown, reload, and session switches cancel timers and in-flight learning
without starting or waiting for extraction.

New facts and lessons are pending and are not searchable or recalled until accepted with
`/memory review`; no model can approve them. At 40 pending items, idle main-TUI maintenance prepares
bounded reject/merge proposals, including on startup for an existing backlog. `/memory review`
displays source content and metadata with the complete prepared batch in one editable dialog. Only
human-submitted rejects and merges apply. A merge rejects its source and keeps the merged target
pending. Stale or conflicting batches are rejected atomically. Models and edits cannot accept items.
`/memory cancel` cancels background preparation. The model runs only in the main interactive TUI
with timeout and lifecycle guards. The full pending snapshot is paged into bounded requests without
normal list-page limits. Expiry runs during idle maintenance on startup and daily, independent of
opening review. A `Memory: N pending` hint counts all pending items and updates after work. While
extraction is running, the same hint also shows `learning …`; completion restores the pending count
or clears the hint. Review offers accept, edit, reject, and forget. Acceptance atomically checks the
displayed content is still pending and unchanged; otherwise it asks you to review again rather than
approving an unseen replacement. `/memory search <query>` and `/memory forget [query]` operate on
approved memory. Accepted memory is injected only into later user runs when relevant, with a short
verification caveat.

Pending unreviewed facts and lessons expire to rejected after 14 days. The persisted rollout anchor
gives candidates already pending at upgrade one final 14-day window from rollout. A human edit or
merge refreshes the item's review age. Accepted, deleted, and recent candidates are preserved.

The SQLite database is `$XDG_STATE_HOME/pi-memory/memory.db` (or `$HOME/.local/state` when
`XDG_STATE_HOME` is unset). The database and SQLite sidecars are owner-only, including existing
files, and existing parent directory permissions are unchanged. The runtime resolves symlinked
directories before checking the filesystem and refuses NFS before opening SQLite. Symlinks for the
database, WAL, shared-memory, and rollback-journal files are rejected, including dangling links.
Schema version 0 is treated as the legacy schema and current schema version is 2. Future schema
migrations must increment the shared version constant; newer databases require matching or newer Pi
code. The readonly compatibility preflight uses SQLite WAL semantics, which may update the `-shm`
coordination file without changing the database or WAL contents.

## Managed settings

Defaults are loaded through the shared extension settings loader from
`$PI_CODING_AGENT_DIR/defaults/memory.json`; optional user preferences are read from
`$PI_CODING_AGENT_DIR/memory.json`. The automatic-learning and model defaults are:

```json
{
  "autoLearn": true,
  "consolidationModel": "cheap"
}
```

Project-scoped facts and lessons use a readable slug plus a hash of the canonical full working path.
This prevents same-basename projects from sharing scoped memory. Moving a project to another
canonical path intentionally creates a separate scope.

Supported settings are `enabled` (boolean), `autoLearn` (boolean, default `true`),
`consolidationModel` (a tier such as `cheap`, or `provider/model-id`), and `lessonInjection`
(`selective` or `all`). Set `"autoLearn": false` in the user preference document to disable
automatic extraction while retaining manual learning. Defaults and preferences merge using the
shared public extension-settings convention, with user preferences taking precedence.

## Runtime tests

Run the isolated runtime and Nix module/package checks with:

```sh
nix build .#checks.x86_64-linux.memory --no-link
```

The check compiles the TypeScript tests with the repository SDK/JSON import stubs and runs them
under `env -i` with private temporary HOME, agent, data, and state directories. Tests do not launch
Pi or touch user memory state. Live TUI/provider verification must use separately coordinated
isolation.
