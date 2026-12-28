# Terminal backend

`types.ts` is the dependency-free shared interface. `tmux.ts` uses only Node built-ins. Native
worker panes, group windows, background-job viewers and external-pane adoption use it. IDs and
server addresses are opaque to the shared interface. Container paths run from outermost to
innermost. For tmux they contain the session and window IDs. The server address is an explicit
socket path.

`capabilities` describes implemented adapter support. Tmux advertises atomic guarded mutations. Its
attach capability is `none` until this interface implements attach. The guarded-mutation capability
covers conditional close, tag updates, presentation and input together. Unsupported backends must
refuse these operations before mutation. The current worker path requires this capability for
post-create ownership publication and nonce-conditioned cleanup. Its launch, rename and cleanup
entry points preflight it, as do unpublished-viewer cleanup and adopted-pane mutations. They do not
substitute client rechecks or document CAS. Unconditional completed-viewer cleanup is unchanged.
This does not prescribe future hc-owned reap after systemd stop.

The backend reports terminal observations only. An exited pane is not proof of process death.
Callers retain socket ownership checks, PID/start-token metadata, placement validation and lifetime
policy. Inspection preserves subprocess errors and incomplete observations for caller validation.

Creation takes the caller's focus-restoration and rename choices. A split with focus restoration and
a new container with rename each use one client request. Presentation mutations remain separate
requests. Window rename still follows a client-side group-tag read. It has no new lifetime
guarantee. Worker transport clears `TMUX` and `TMUX_PANE`, permits 256 KiB and explains
killed-client timeouts. Background placement inspection keeps its inherited environment, 4 KiB limit
and original errors. Detached root creation uses a named server, caller-filtered environment and the
default output limit. Viewer calls inherit the environment and use the default output limit with
five-second timeouts. Their caller retains command failure conversion and ignored-result policy. A
configured server reference adds the private config path without affecting ordinary close calls.
Viewer creation observes only the pane ID. It adds no focus, rename, title, tag or inspection calls.
External adoption retains raw stdout, a 256 KiB limit and five-second timeouts. It always clears
`TMUX_PANE` and clears `TMUX` only for explicit sockets. Caller discovery inherits `TMUX`.

`closePane` accepts either nonempty pane-local tags or an exact listed identity. Worker close still
compares its nonce tag. Unpublished-viewer close compares server PID, pane ID, window ID, pane PID
including an empty string, and the raw backend-rendered start command. All five comparisons and
close run in one server operation. The command must remain literal even with format delimiters. A
respawn after listing must fail the full command comparison. Identity mismatch returns false without
closing. This exact identity-conditioned close is an optional tmux capability, not a requirement for
herdr or every backend. An unsupported backend must throw before mutation. Generic cleanup must fail
closed rather than substitute an unconditional close. Identity-conditioned tag, presentation and
input mutations are likewise optional. Supported conditions and multi-tag updates run in one server
operation. Adoption compares server PID, pane PID, window ID and the caller-selected control tag,
including an empty tag. Client rechecks, a nonce-only check or document CAS followed by close are
not equivalent. No condition means unconditional close, as used for completed viewers. These
observations never attest process liveness. Do not expose raw commands or format strings. Group
allocation, overflow, names, tag meaning, viewer commands, adoption and topology stay outside this
module. Later PRs in #1127 add input and subscriptions as needed. Worker launch uses a private
atomic `scope-entered` file and `fs.watch` under a five-second deadline. External adoption lifetime
changes require separate approval.

## Herdr viewer placement

`herdr.ts` is an independent placement adapter, not a runtime route or an ownership backend. Use an
explicit socket and workspace reference and a configured absolute hc executable. `createViewerTab`
launches only `[hc, "attach", address]` as argv in a fresh tab. Pass private hc socket/session
settings through the launch environment when needed. The hc address stays separate from the returned
Herdr placement reference.

Save the created reference before `moveViewerToSplit`. It uses incremental `pane.move` to split
right or down in an existing tab, preserving its occupied panes and removing the empty staging tab.
A failed or unanswered move throws `HerdrPlacementError` with the last-known source and attempted
destination. Either placement may need reconciliation. There are no retries or rollback closes.
Creation with a lost reply also needs caller reconciliation of the workspace.

`focusViewer` and `closeViewer` operate only on the explicit viewer reference. Close is
unconditional and requires caller authorization. It is not stale-record cleanup, a worker stop, or
an hc kill. Guarded close, metadata and input are unsupported. Generic ownership code must refuse
those operations before calling this unconditional primitive. No pane or terminal observation is
used to infer worker liveness. No user shell hooks are used.

`herdr.test.mjs` exercises one composed split against external private servers. Build
`terminal/dist` first. Run it with `env -i` and private HOME, XDG paths and sessions. Set
`HERDR_BIN`, `HERDR_SOCKET_PATH` and `HERDR_PANE_ID` to an occupied pane in a private split tab. Set
`HC_BIN`, `HC_SOCKET`, `HC_SESSION` and `HC_ADDRESS` to an existing private hc terminal. Run
`node terminal/herdr.test.mjs` under a timeout. It preserves the destination and closes only the new
viewer. The fixture owner stops the servers and removes private state.

## Flat hc hosting

`hc.ts` implements the separate `TerminalHost` facet. It does not implement legacy tmux placement
operations or invent sessions and windows. `HcTerminal.discover({socketPath})` requires an explicit
absolute same-user socket in a same-user private directory and probes generation 1 and the required
methods through a framed hello. It never consults environment hints, starts a server or reconnects.
Filesystem checks authenticate only the local endpoint. They provide no peer PID or incarnation
proof. `discovery.coreId` persists across daemon restarts. No API observation proves workload
liveness.

`run` accepts an absolute executable argv, cwd, environment overrides and create-time labels. It
always disables parent coupling, parent notifications and kept-terminal shell recovery. It never
sends a shell line or types a launch command. Systemd, launch gates, flock, routing and placement
remain caller concerns. Existing tmux consumers are unchanged.

`list`, `get` and `read` return observations. The default zero-history read is passive. Positive
history may scroll full-screen programs. `attach` supplies first paint and live terminal bytes, not
an audit log. Its async iterator grants DATA credit only after the consumer advances past a yielded
payload. Streams are single-consumer. Consumers must call `close` to cancel a pending iterator read.
Observers require confirmed ordered resize notifications. Active viewers share resizing without
exclusive size control. Human input always uses DATA. Automatic replies must be tagged at their
source and require both hello support and attach confirmation. Otherwise they are refused without
sending input. There is no byte inspection or automatic-to-human fallback.

`subscribe` returns an initial snapshot and ordered event, heartbeat and missed-snapshot
notifications. It does not infer process liveness or silently reconcile missed events. The caller
must replace its snapshot after `missed` and open a fresh subscription after disconnect. Framed
upgrade preserves buffered bytes. Payloads are limited to 16 MiB and receive and send queues are
bounded. RPC deadlines default to five seconds and may be configured up to sixty seconds. Timeout or
disconnect rejects pending requests. A mutation's result may be unknown. No request is retried.

`close` on an attachment or subscription and `dispose` only disconnect clients. Hosted work
survives. `kill` is a separate unconditional destructive primitive. The caller must authorize the
exact resource. It provides no atomic ownership guard. Later reap callers must stop or establish
death through systemd before invoking it. No worker or background-job integration is enabled here.

Build and run the real behavior test with a declared nixpkgs-pi `herdr-core` binary.

```sh
tsc -p terminal
env -i PATH="$PATH" HOME="$private_home" XDG_RUNTIME_DIR="$private_runtime" \
  HC_BINARY="$hc/bin/hc" node --test terminal/hc.test.mjs
```

The test creates its own private home, runtime, session and explicit socket. It starts and stops
only that private core. Literal argv, labels, subscriptions, reads and a counter across attach
disconnect are exercised before explicit teardown. It needs no user daemon, credentials or timing
sleeps.

`tsc -p terminal` emits ESM and declarations into `terminal/dist`. The background-job check builds
this artifact and exercises its implementation through the migrated placement consumer. The package
publication and bridge/Paseo consumption mechanism are deferred.
