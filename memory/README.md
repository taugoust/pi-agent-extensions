# Memory extension

Adapted from [`samfoy/pi-memory`](https://github.com/samfoy/pi-memory), upstream commit
`0d6339dc1cf2eb1667723c2d7a5a008c78db72c6`. See [`UPSTREAM.md`](./UPSTREAM.md) and
[`LICENSE`](./LICENSE) for provenance and attribution.

The extension only opens memory in a main interactive TUI session. It records no transcript history.
Learning is an explicit `/memory learn` action over user inputs observed from Pi's `input` event
with `source: "interactive"` and matched to a user-started run. The extraction model is
`openai-codex/gpt-6-luna` by default and is called through Pi's built-in model registry.

New facts and lessons are pending and are not searchable or recalled until accepted with
`/memory review`. Review offers accept, edit, reject, and forget. `/memory search <query>` and
`/memory forget [query]` operate on approved memory. Accepted memory is injected only into later
user runs when relevant, with a short verification caveat.

The SQLite database is `$XDG_STATE_HOME/pi-memory/memory.db` (or `$HOME/.local/state` when
`XDG_STATE_HOME` is unset). The runtime resolves symlinked directories before checking the
filesystem and refuses NFS before opening SQLite. Symlinks for the database, WAL, shared-memory, and
rollback-journal files are rejected, including dangling links.

## Managed settings

Defaults are loaded through the shared extension settings loader from
`$PI_CODING_AGENT_DIR/defaults/memory.json`; optional user preferences are read from
`$PI_CODING_AGENT_DIR/memory.json`. The default model setting is:

```json
{
  "consolidationModel": "openai-codex/gpt-6-luna"
}
```

Project-scoped facts and lessons use a readable slug plus a hash of the canonical full working path.
This prevents same-basename projects from sharing scoped memory. Moving a project to another
canonical path intentionally creates a separate scope.

Supported settings are `enabled` (boolean), `consolidationModel` (`provider/model-id`), and
`lessonInjection` (`selective` or `all`). Defaults and preferences merge using the shared public
extension-settings convention.

## Runtime tests

Run the isolated runtime and Nix module/package checks with:

```sh
nix build .#checks.x86_64-linux.memory --no-link
```

The check compiles the TypeScript tests with the repository SDK/JSON import stubs and runs them
under `env -i` with private temporary HOME, agent, data, and state directories. Tests do not launch
Pi or touch user memory state. Live TUI/provider verification must use separately coordinated
isolation.
