# Session Search

`pi-session-search` provides keyword search over local Pi session transcripts. This repository
imports/adapts session parsing and summary helpers from `samfoy/pi-session-search` at
[`727d18d246fb7f4c47103be6f41e796cb85392b2`](https://github.com/samfoy/pi-session-search/tree/727d18d246fb7f4c47103be6f41e796cb85392b2).
The MIT notice is retained in [`LICENSE`](./LICENSE); adaptations and omitted upstream components
are documented in [`THIRD_PARTY.md`](../THIRD_PARTY.md).

## Configuration

Enable `programs.pi.extensions.session-search`. It is disabled by default. Search configuration is
provided through the managed `defaults/session-search.json`; enabling the extension never performs
interactive setup or writes configuration into a user's session directories.

The index belongs in a session-root-specific directory under `$XDG_STATE_HOME/pi/session-search`
(default `~/.local/state/pi/session-search`), separate from the configured agent directory and
session transcripts. NFS-backed or symlinked index locations are rejected. Keyword search does not
need an embedding provider. Optional embeddings are configured with the Nix `embedding` option;
provider failures preserve keyword results. Remote embedding sends session text and search queries
to the configured provider. The startup primer is disabled by default and can be enabled with
`primer.enabled = true`.

Session discovery uses Pi's active `sessionManager.getSessionDir()` and its archive sibling, so
custom agent directories and Pi's session-directory overrides are respected. Only interactive main
sessions may index/search. Native workers, coordinators, and headless invocations are excluded using
Pi-agent-extensions runtime markers.

## Privacy and performance

Indexing runs in a dedicated Node child process, separate from Pi's native Bun runtime. The Nix
package pins an absolute Node executable and includes a bundled JavaScript worker. Use the
repository's Nix/Home Manager bundle; an unbundled `pi install` of the TypeScript source does not
include the generated worker. Startup and shutdown are asynchronous; if the packaged worker cannot
be started, indexing stays unavailable instead of falling back to a blocking main-thread scan. The
extension does not inspect supervisor, job, coordinator, or unrelated session stores.

Check: `nix build --no-link .#checks.x86_64-linux.session-search`.
