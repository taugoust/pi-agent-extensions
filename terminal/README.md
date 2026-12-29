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
respawn after listing must fail the full command comparison. A tag or identity mismatch returns
false without closing. This exact identity-conditioned close is an optional tmux capability, not a
requirement for herdr or every backend. An unsupported backend must throw before mutation. Generic
cleanup must fail closed rather than substitute an unconditional close. Identity-conditioned tag,
presentation and input mutations are likewise optional. Supported conditions and multi-tag updates
run in one server operation. Adoption compares server PID, pane PID, window ID and the
caller-selected control tag, including an empty tag. Client rechecks, a nonce-only check or document
CAS followed by close are not equivalent. No condition means unconditional close, as used for
completed viewers. These observations never attest process liveness. Do not expose raw commands or
format strings. Group allocation, overflow, names, tag meaning, viewer commands, adoption and
topology projection stay outside this module. Later PRs in #1127 add input and subscriptions as
needed. Worker launch uses a private atomic `scope-entered` file and `fs.watch` under a five-second
deadline. External adoption lifetime changes require separate approval.

## Consumer observations and allocation

`listRootContainers` and `listTopologyPanes` each take one request and return caller-selected tags.
Topology rows preserve linked windows across roots. `command` remains the raw start command, while
`currentCommand` describes the foreground command. These new reads force UTF-8 for their internal
separator. `listContainers` reads one root's membership in one request. No read proves liveness.
`decodeTmuxLaunchCommand` conservatively decodes quoted start commands and returns `undefined` for
malformed input. The older prefix-selected `commandText` behavior is unchanged.

`PaneLaunch` accepts a shell `command`, literal `argv`, or neither for the default shell, plus
environment overrides. `observePlacement` returns root and container IDs in the allocation reply.
`createContainer` with `newRoot` and an undefined root asks tmux to allocate its own session name.
Whole-container and whole-root close remain unconditional caller-authorized placement operations.
Tag patches can be unconditional or atomically conditioned on either tags alone or the existing full
observation. An expected empty tag matches both absent and empty values.

Transport options retain their existing defaults. Consumers can select `utf8`, `timeoutMs`,
`trimOutput: "end"` and an absolute `newSessionScope` systemd-run executable. That scope applies
only to explicit-server new-session allocation. Failure propagates without an unscoped retry.
Inherited server selection remains available on the bridge's inspection, creation, layout and
pane-close operations without a discovery request.

## Shared topology and attach

`@taugoust/pi-terminal/topology` exports `TerminalTopologyBackend`, `TmuxTopologyBackend` and
`HerdrTopologyBackend`. This bounded facade leaves the older placement interfaces unchanged.
`topologyKinds` lists the backends at runtime. `discoverServers` never starts servers. Tmux keeps
the existing candidate directories, `TMUX` and `PASEO_TMUX_SOCKETS`. Herdr reads
`PASEO_HERDR_SOCKETS`, `HERDR_SOCKET_PATH`, the default socket and every named session socket under
its config directory. Both environment lists are JSON arrays of socket paths. `defaultServer` picks
the target for a new placement and `isMissingServerError` recognises an unreachable server. Herdr's
executables default to `herdr` and `hc` on `PATH`. `hostPane` reads the current placement
environment without I/O. `locatePane` observes one pane for bridge sampling. It returns `undefined`
when a reachable server lacks the pane and throws other failures. `snapshot` observes root
containers and panes, including linked tmux windows.

Snapshots preserve raw commands, literal argv when available, selected tags, foreground processes,
names, titles and working directories. Herdr roots are workspaces and its containers are tabs.
Native panes expose their terminal ID. hc viewers expose the hosted terminal separately from their
Herdr placement. Neither observation grants ownership. Consumers retain classification, private
registry validation, trust publication and all lifetime policy. A detached viewer is not hc death.

`attach` returns a literal executable, arguments and environment for a generic PTY. Tmux uses the
configured pane proxy. Native Herdr panes use `herdr terminal attach TERMINAL_ID`. hc viewers use
`hc attach ADDRESS` with their explicit `HC_SOCKET`. `presentationTerminalId` preserves the existing
tmux and hc hashes and identifies native Herdr terminals by socket incarnation and terminal ID.
Stale tmux presentation records return no terminal ID.

`attachPresentation(ref, options?)` observes an existing `TerminalPresentation` and asynchronously
returns the same attachment specification without requiring a current native viewer. It returns
`undefined` for mismatched identity or a missing native pane. hc discovery and get errors propagate.
An hc reference must use its canonical socket path and exact address. Its optional old Herdr viewer
reference is not consulted. Native references must match the observed server incarnation and target.
The helper never creates or closes terminals, grants ownership or proves workload liveness. The
caller remains responsible for trusting the current recorded source and its lifetime.

Creation, title, explicit close and agent placement environment are backend operations. Herdr split
creation uses a fresh staging tab followed by the existing incremental move. A failed move retains
its reconciliation references and never rolls back by closing a potentially moved pane. New Herdr
roots currently allocate the default shell. Custom argv and shell commands are supported in new tabs
and splits. Guarded metadata and close are unsupported on Herdr and refuse before requests. Tmux
delegates to its existing atomic operations and retains the caller's exact scope transport.
Capabilities also distinguish optional tiled layout and server process-death proof. Herdr provides
neither. Its missing socket never confirms server death. These are not workload liveness APIs.

## Linux hc endpoint discovery

`hc-endpoint.ts` exports `resolveHcEndpoint(env)` using only Node built-ins. A nonempty `HC_SOCKET`
wins. Otherwise it uses the packaged hc 0.1.23 Linux defaults from `paths.rs` and
`platform/unix.rs`. The trimmed `HC_SESSION` selects the session, with blank values choosing
`default`. Sockets go under `XDG_RUNTIME_DIR/herdr-core`, then an existing
`/run/user/<uid>/herdr-core`, then the session state directory under `XDG_STATE_HOME` or
`HOME/.local/state`. Empty XDG values use their defaults. Relative socket paths are returned
relative to the caller's working directory as absolute paths.

This intentionally does not read hc config. Set `HC_SOCKET` for any configured nondefault socket.
The packaged CLI offers no nonstarting endpoint query. On Linux, `hc server status` starts a missing
core because `platform/unix.rs` allows it and `cli.rs` calls `connect_or_start`. `hc connect` also
starts a missing core. Neither command is suitable for discovery.

Resolution makes no connection, creates no directories and never invokes hc. There is no Python,
TOML parser, new runtime dependency or PATH lookup. The caller must pass the chosen path to the host
for socket checks and protocol probing and refuse unreachable hc with a start-or-point-at-hc error.
`reachHc` is that refusal. `hcLaunchEnvironment` passes the caller's `PATH`, `XDG_RUNTIME_DIR` and
user bus to programs that run `systemctl --user`, because hc terminals start from the core's
environment. There is no backend selection, autostart, silent tmux fallback or workload-liveness
claim here.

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

`createViewerTab` can label the new tab and pane. A split target without a pane lets Herdr pick one
in the tab. `hasTab` reports whether a tab exists, for placement only. `locatePane` reads the
current workspace and tab of an existing pane, such as the caller's `HERDR_PANE_ID`. `focusViewer`
and `closeViewer` operate only on the explicit viewer reference. Close is unconditional and requires
caller authorization. It is not stale-record cleanup, a worker stop, or an hc kill. Guarded close,
metadata and input are unsupported. Generic ownership code must refuse those operations before
calling this unconditional primitive. No pane or terminal observation is used to infer worker
liveness. No user shell hooks are used.

`herdr.test.mjs` exercises one composed split against external private servers. Build
`terminal/dist` first. Run it with `env -i` and private HOME, XDG paths and sessions. Set
`HERDR_BIN`, `HERDR_SOCKET_PATH` and `HERDR_PANE_ID` to an occupied pane in a private split tab. Set
`HC_BIN`, `HC_SOCKET`, `HC_SESSION` and `HC_ADDRESS` to an existing private hc terminal. Run
`node terminal/herdr.test.mjs` under a timeout. It preserves the destination and closes only the new
viewer. The fixture owner stops the servers and removes private state.

Background-job viewers inside Herdr run the job follower with `removeOnExit`. The follower ends
shortly after its unit, so the hc terminal disappears and its `hc attach` pane closes itself. Job
reap therefore has no hc or Herdr cleanup. `background-job/herdr-viewer.test.mjs` runs from the
compiled background-job tree against the same private servers. It also needs `HERDR_PANE_ID`, `hc`
on `PATH`, and `nix/fake-systemd.py` as `systemd-run` and `systemctl` with `TEST_SYSTEMD_STATE`.

## Native workers in Herdr

Pi inside Herdr (`HERDR_ENV=1`) or inside an hc worker launches native workers through
`subagent/tui-worker-hc-terminal.ts`. A worker's own manifest decides, so a tmux worker stays on
tmux. An unreachable hc refuses before any unit, scope or manifest exists. The unchanged launch gate
runs as `/bin/sh -c GATE` in an hc terminal with nonce and group labels. A Herdr pane runs only
`hc attach ADDRESS`. A group's first worker opens a tab named after the window and later workers
split it to the right. Closing the pane or detaching never stops the worker. Its systemd scope and
flock keep their meaning. The record is
`{backend:"hc", socketPath, paneId, ownershipNonce, windowId, herdr}`, where `paneId` is the hc
address and `windowId` the group tab. Owned reap and startup stop call `kill` and then `rm` only
after the scope stop. Later aliases update the current viewer's pane label after matching its server
incarnation, hc socket/address and worker nonce/group labels through the shared topology snapshot.
The group tab label changes only when requested and the viewer is still in its recorded tab and
workspace. A moved viewer never renames a foreign tab. These are separate presentation writes, not
atomic ownership mutations or cleanup authority. Jobs started inside an hc worker show their viewer
next to the worker's Herdr pane. Once the user closed that pane, the viewer opens its own tab in the
worker's workspace. `subagent/hc-worker.test.mjs` runs a real Pi worker this way in the herdr check.
It also needs `PI_TUI_TEST_PI`, `tmux` on `PATH` and the Pi SDK in `node_modules`.

## Flat hc hosting

`HcTerminal.discover({socketPath})` requires an explicit absolute same-user socket in a private
same-user directory and probes the generation and required methods. It never starts a daemon. `run`
accepts absolute argv, cwd, environment overrides and create-time labels and returns the hc address.
Parent coupling, notifications and kept-terminal shell recovery are disabled. `removeOnExit` drops
the terminal when its program exits. hc then reports a later `kill` as removed. `get` and `list`
report observations only, including address, argv, cwd, name, labels, exit code and signal.
`list({includeFinished: true})` includes finished records. Listing excludes remote-machine
addresses, whose PIDs are not local process observations. `read` always requests zero history for
passive startup diagnostics. `kill` is unconditional and requires caller authorization. Owned reap
must follow systemd stop or death. A stopped program leaves a finished record that `kill` keeps.
`remove` drops it and refuses a live terminal.

Each operation uses one plain UTF-8 newline JSON-RPC connection with a five-second deadline,
configurable up to sixty seconds, and a 16 MiB reply limit. Disconnect or timeout may leave a
mutation's outcome unknown. Nothing is retried. Disconnect does not kill hosted work. The host
advertises attach and guarded mutations as `none`. Viewers run the hc attach CLI through Herdr. No
attach stream, subscriptions, routing or workload-liveness inference is implemented here.

Build `terminal/dist`, then run `node --test terminal/hc.test.mjs` against an external private core.
The fixture owner supplies `env -i`, private HOME and XDG paths, `HC_SESSION`, `HC_SOCKET` and
`HC_BIN`. Start the core at `$XDG_RUNTIME_DIR/herdr-core/$HC_SESSION.sock` so the same test checks
explicit and default endpoint resolution. Stop the core afterward. The single real test also checks
argv, labels, diagnostics and explicit kill.

## Compiled package

`tsc -p terminal` emits ESM and declarations into `terminal/dist`. The background-job check builds
this artifact and exercises its implementation through the migrated placement consumer.

`terminal/package.nix` builds `@taugoust/pi-terminal` without npm installation or runtime
dependencies. `nix build .#terminal` produces a package root containing `package.json`, `dist`,
`LICENSE` and a Nix setup hook. The typed subpaths are `@taugoust/pi-terminal/types`, `/tmux`,
`/hc`, `/hc-endpoint`, `/herdr`, `/presentation` and `/topology`. There is no root barrel or raw
terminal command API.

Consumers call the derivation from an existing source input or an immutable `fetchFromGitHub`
revision and hash. Neither needs a new flake input or a registry dependency in an npm lockfile. For
example, with `terminalSource` pointing to the pi-agent-extensions source tree,

```nix
piTerminal = pkgs.callPackage "${terminalSource}/terminal/package.nix" { };
```

Add `piTerminal` to a consumer's `nativeBuildInputs`. Its setup hook links
`node_modules/@taugoust/pi-terminal` after configuration, so npm installation finishes first. Keep
that link in the installed consumer tree for runtime imports. The package output contains compiled
JavaScript and declarations only, not the terminal TypeScript sources or the extension framework.

For a development shell, add `piTerminal` to `nativeBuildInputs` and call `linkPiTerminal` in
`shellHook` from the repository root. Running `npm ci` removes the link. Re-enter the Nix shell or
call `linkPiTerminal` again afterward. No npm dependency or lockfile change is needed.
