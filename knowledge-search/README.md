# Knowledge Search

This extension indexes configured local Markdown and text directories and provides keyword search,
optional semantic embeddings, note reading, and a folder overview.

Runtime code and behavior tests are adapted from
[`samfoy/pi-knowledge-search`](https://github.com/samfoy/pi-knowledge-search), pinned at commit
[`e5f0cfb5230532ae6f74fab8d6e0efed0058c90e`](https://github.com/samfoy/pi-knowledge-search/tree/e5f0cfb5230532ae6f74fab8d6e0efed0058c90e).
The upstream MIT license is retained in [`LICENSE`](./LICENSE).

## Settings

Enable `programs.pi.extensions.knowledge-search` and set `directories` to the note roots you want
indexed. See the [Nix examples](../docs/configuration.md#knowledge-search). Named options and
`.settings` generate `defaults/knowledge-search.json` with this shape:

```json
{
  "directories": ["~/notes", "~/docs"],
  "extensions": [".md", ".txt"],
  "exclude": ["node_modules", ".git", ".obsidian", ".trash"],
  "dimensions": 1536,
  "overview": {
    "inject": true,
    "maxDepth": 2,
    "maxFoldersPerDir": 20,
    "maxKeywordsPerFolder": 5
  },
  "embedding": null
}
```

Embedding is disabled by default, so FTS5 keyword search works without an API key. Optional
providers are `openai`, `openai-compatible` (requires an explicit `baseUrl`), and `ollama`. Select
credentials with `apiKeyEnv`; the key itself is never stored in settings. Embedding failures
preserve keyword indexing and search. A remote embedder receives note chunks and search queries;
keep credentials in the named environment variable, never in Nix values.

The index is stored under a configuration-specific directory within
`$XDG_STATE_HOME/pi/knowledge-search` (or `~/.local/state/pi/knowledge-search` when unset). The
namespace hashes source directories and indexing settings, never credentials. NFS-backed index
locations are rejected. An empty `directories` array creates no index state. Full AgentSH mode is
unsupported and fails closed rather than reading source directories through the native filesystem.

Initial synchronization is lazy: startup may load an existing index for the optional overview, and
the first search synchronizes configured directories. Use `/knowledge-reindex` to refresh changed,
added, or removed files later; no filesystem watcher runs. `/knowledge-overview` explicitly sends a
fresh overview even when automatic startup injection is disabled.

## Tools

- `knowledge_search` searches the local FTS5 index and optionally fuses embedding results.
- `kb_read` reads an indexed note by path, basename, or wikilink.
- `/knowledge-overview` emits a fresh folder overview.
- `/knowledge-reindex` synchronizes changed, added, and removed files.

Tool output is capped at 50 KiB and 2,000 lines; `kb_read.max_bytes` can lower the read limit.
Remote Bedrock Knowledge Bases and AWS SDK integrations are not included.

## Checks

From the repository root:

```sh
nix build --no-link .#checks.x86_64-linux.knowledge-search
```

This runs the imported and adapted behavior tests, checks the packaged runtime dependency closure,
and audits the isolated test environment. Use the appropriate system attribute on other hosts.
