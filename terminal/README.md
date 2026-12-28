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

## Linux hc endpoint discovery

`hc-endpoint.ts` exports `resolveHcEndpoint(pythonExecutable, env)` independently of any host or
runtime selector. It mirrors the packaged hc 0.1.23 `Paths::from_env`, `platform/unix.rs` and
`config::load`. It returns an absolute socket path relative to the caller's working directory. It
validates the trimmed session and hc socket length limit. A nonempty `HC_SOCKET` wins without
reading config. Otherwise it parses the entire XDG or HOME config with `tomli` 2.4.0, which supports
TOML 1.1 like the packaged hc parser, including `\\xHH` escapes. Python 3.13's standard `tomllib` is
not sufficient. Like hc, unreadable, malformed or incorrectly typed config selects defaults. Unknown
fields are ignored. Accepted shell and headless values skip later business validation.

Defaults use `XDG_RUNTIME_DIR`, then an existing `/run/user/<uid>`, then the session state directory
under `XDG_STATE_HOME` or `HOME/.local/state`. Empty XDG values use their defaults. Config is under
`XDG_CONFIG_HOME` or `HOME/.config`. Blank `HC_SESSION` selects `default`. Neither
`HC_TERMINAL_SOCKET` nor Herdr placement variables override hc's discovery contract.

The caller must supply a trusted absolute `/nix/store/.../bin/python3` executable from
`pkgs.python3.withPackages (ps: [ ps.tomli ])` using the existing Nixpkgs input. That input provides
Python 3.13.14 and `tomli` 2.4.0. Parsing uses one isolated `python3 -I` process with a five-second
timeout. The packaged parser must be importable under `-I`. There is no PATH lookup, parser fallback
or escape preprocessing. Python and tomli are not bundled here. The future package/module still
needs to supply that Python environment's `/bin/python3` as a trusted runtime argument to the
selector. `nix/module.nix` currently references plain Python only for activation scripts and does
not expose this runtime dependency. This helper does not complete that wiring.

Resolution makes no connection, creates no directories, never invokes hc and never starts a core. It
does not verify socket ownership, protocol identity or workload liveness. The future host and
selector must check the chosen endpoint and refuse unreachable hc with a start-or-point-at-hc error.
There is no tmux fallback or backend selection here.

After `tsc -p terminal`, run the compact public behavior test with private paths and an explicit
Nix-store Python environment containing tomli. Set `root=$(mktemp -d /tmp/hcep.XXXXXX)` and run
`env -i HOME="$root" XDG_CONFIG_HOME="$root/config" XDG_RUNTIME_DIR="$root/run"`
`HC_TEST_PYTHON=/nix/store/<python>/bin/python3 /absolute/node --test terminal/hc-endpoint.test.mjs`
under a timeout. Remove the private root afterward.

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

`HcTerminal.discover({socketPath})` requires an explicit absolute same-user socket in a private
same-user directory and probes the generation and required methods. It never starts a daemon. `run`
accepts absolute argv, cwd, environment overrides and create-time labels and returns the hc address.
Parent coupling, notifications and kept-terminal shell recovery are disabled. `get` reports
observations only. `read` always requests zero history for passive startup diagnostics. `kill` is
unconditional and requires caller authorization. Owned reap must follow systemd stop or death.

Each operation uses one plain UTF-8 newline JSON-RPC connection with a five-second deadline,
configurable up to sixty seconds, and a 16 MiB reply limit. Disconnect or timeout may leave a
mutation's outcome unknown. Nothing is retried. Disconnect does not kill hosted work. The host
advertises attach and guarded mutations as `none`. Viewers run the hc attach CLI through Herdr. No
attach stream, subscriptions, routing or workload-liveness inference is implemented here.

Build `terminal/dist`, then run `node --test terminal/hc.test.mjs` against an external private core.
The fixture owner supplies `env -i`, private HOME and runtime paths, `HC_SOCKET` and `HC_BINARY`,
and stops the core afterward. The single real test checks argv, labels, diagnostics and explicit
kill.

`tsc -p terminal` emits ESM and declarations into `terminal/dist`. The background-job check builds
this artifact and exercises its implementation through the migrated placement consumer. The package
publication and bridge/Paseo consumption mechanism are deferred.
