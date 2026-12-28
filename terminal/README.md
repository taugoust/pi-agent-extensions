# Terminal backend

`types.ts` is the dependency-free shared interface. `tmux.ts` uses only Node built-ins. The first
migration covers background-job placement inspection. Identifiers and server addresses are opaque to
the shared interface. Container paths run from outermost to innermost. For tmux they contain the
session and window IDs. The server address is an explicit socket path.

The backend reports terminal observations only. An exited pane is not proof of process death.
Callers retain socket ownership checks, PID/start-token metadata, placement validation and lifetime
policy. Inspection preserves subprocess errors and incomplete observations for caller validation.

Later PRs in #1127 add discovery, container/pane creation, metadata, input, capture, subscriptions,
focus and close as their consumers migrate. Atomic expected-tag and identity predicates must stay
server-side for conditional close and tag mutation. Add only predicates required by actual callers.
Do not replace them with inspect followed by an unconditional mutation or expose raw commands or
format strings. Group allocation, overflow, names, tag meaning, viewers, adoption and topology stay
outside this module. The existing paired launch rendezvous remains unchanged until its backend
migration. Replacing it and changing external adoption lifetime require separate approval.

`tsc -p terminal` emits ESM and declarations into `terminal/dist`. The background-job check builds
this artifact and exercises its implementation through the migrated placement consumer. The package
publication and bridge/Paseo consumption mechanism are deferred.
