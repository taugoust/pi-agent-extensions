# Terminal backend

`types.ts` is the dependency-free shared interface. `tmux.ts` uses only Node built-ins. Native
worker panes and group windows use it alongside background-job placement inspection. Identifiers and
server addresses are opaque to the shared interface. Container paths run from outermost to
innermost. For tmux they contain the session and window IDs. The server address is an explicit
socket path.

The backend reports terminal observations only. An exited pane is not proof of process death.
Callers retain socket ownership checks, PID/start-token metadata, placement validation and lifetime
policy. Inspection preserves subprocess errors and incomplete observations for caller validation.

Creation takes the caller's focus-restoration and rename choices. A split with focus restoration and
a new container with rename each use one client request. Presentation mutations remain separate
requests. Window rename still follows a client-side group-tag read. It has no new lifetime
guarantee. Worker transport clears `TMUX` and `TMUX_PANE`, permits 256 KiB and explains
killed-client timeouts. Background placement inspection keeps its inherited environment, 4 KiB limit
and original errors. Detached root creation uses a named server, caller-filtered environment and the
default output limit.

`closePane` requires nonempty `expectedTags`. Its current consumer supplies one pane-local nonce tag
and a hex value. The backend compares that tag and closes the pane server-side in one request. A
missing or changed nonce must leave the pane untouched, including when it changes after an earlier
inspection. This is the minimum guarantee a herdr implementation must match. It does not attest
server incarnation or process liveness. Broader identity predicates and atomic tag mutations wait
for their consumers. Do not replace conditional close with inspect followed by unconditional close
or expose raw commands or format strings. Group allocation, overflow, names, tag meaning, viewers,
adoption and topology stay outside this module. Later PRs in #1127 add input and subscriptions as
needed. Worker launch uses a private atomic `scope-entered` file and `fs.watch` under a five-second
deadline. External adoption lifetime changes require separate approval.

`tsc -p terminal` emits ESM and declarations into `terminal/dist`. The background-job check builds
this artifact and exercises its implementation through the migrated placement consumer. The package
publication and bridge/Paseo consumption mechanism are deferred.
