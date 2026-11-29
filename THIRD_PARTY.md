# Third-party source attribution

The following files were copied/adapted from https://github.com/narumiruna/pi-extensions at reviewed
commit `012c08dc` under the MIT license. Original license notices are retained.

- `workflows/worktree/*.ts` and `workflows/goal/*.ts`: copied/adapted from
  `packages/pi-worktree/src` and `packages/pi-goal/src` at
  `012c08dc9c17f7ef4adaf92c6a5fe1d036653c7c`. Native dialogs replace toolkit menus; Goal defaults
  and Pi 1.0 compatibility are adapted. Original licenses are retained in both subdirectories.
- `btw/{side-thread,conversation-context}.ts` and `btw/candidate/*.ts`: copied/adapted from
  `packages/pi-btw/src` (0.61.2) at `012c08dc9c17f7ef4adaf92c6a5fe1d036653c7c`, with separate Paseo
  and terminal integration; see `btw/LICENSE`. `btw/candidate-runtime.ts` is the generated terminal
  bundle.
- The terminal BTW bundle also includes `@narumitw/pi-tui-kit` 0.65.6 (MIT), `diff` 9.0.0
  (BSD-3-Clause), `grok-mermaid` 0.2.3 (Apache-2.0), and `highlight.js` 11.12.0 (BSD-3-Clause).
  Exact archive hashes and the static-highlighter bundling adaptation are in `nix/btw-terminal.nix`;
  original dependency notices are retained in `btw/terminal-licenses/`. Pi's SDK packages are
  external, not bundled.
- `stamp/{stamp,format,metadata,settings}.ts`, `stamp/{format,metadata}.test.ts`:
  `packages/pi-stamp/src` and `test`; see `stamp/LICENSE`.
- `progress/{progress-widget,progress-state,settings}.ts`, `progress/settings.test.ts`:
  `packages/pi-progress/src` and `test`; see `progress/LICENSE`.
- `cache-hit-monitor/{cache-hit-monitor,metrics}.ts`, `cache-hit-monitor/metrics.test.ts`:
  `packages/pi-cache-hit-monitor/src` and `test`; see `cache-hit-monitor/LICENSE`.
- `shared/terminal-text.ts`: `packages/pi-tui-kit/src/terminal-text.ts`; see
  `shared/terminal-text.LICENSE`.
- `openai-accounts/*.ts` (excluding the replaced account menu): adapted from
  `narumiruna/pi-extensions` `packages/pi-accounts/src` at
  `012c08dc9c17f7ef4adaf92c6a5fe1d036653c7c` for OpenAI-only phase 2; see `openai-accounts/LICENSE`.
  `PI_ACCOUNT` selection and Codex legacy import are disabled; unused account menu and full upstream
  README are omitted.
- `openai-accounts/node_modules/proper-lockfile`, `graceful-fs`, nested `retry`, and `signal-exit`:
  runtime source vendored to make Nix-installed extension loading independent of Pi's private
  dependency tree. Versions: proper-lockfile 4.1.2, graceful-fs 4.2.11, retry 0.12.0 (nested),
  signal-exit 3.0.7. Each package's original license file is retained.

## Other upstream sources

- `memory/`: adapted from [samfoy/pi-memory](https://github.com/samfoy/pi-memory) at
  `0d6339dc1cf2eb1667723c2d7a5a008c78db72c6` under MIT; see `memory/LICENSE`.
- `subagent/profiles.ts` and adapted `subagent/agents/{scout,worker,reviewer,oracle}.md`: adapted
  from `nicobailon/pi-subagents`
  `src/agents/{frontmatter.ts,agents.ts,agent-selection.ts,agent-scope.ts}` and
  `agents/{scout,worker,reviewer,oracle}.md` at reviewed commit `3ce6185a`. Profile
  parsing/discovery is narrowed to supported frontmatter and trusted scopes; builtin roles use
  guarded native tools only. Original MIT license is retained in `subagent/agents/LICENSE`.

- `subagent/acceptance.ts` and `subagent/acceptance.test.ts`: explicit gate input parsing and typed
  JSON output validation/failure controls adapted from `nicobailon/pi-subagents`
  `src/runs/shared/acceptance.ts` and `test/unit/typed-gate-output.test.ts` at reviewed snapshot
  `3ce6185a`. The acceptance/typed-gates sections of upstream `docs/tool-reference.md` inform the
  narrowed contract. Original MIT notice (Copyright (c) 2026 Nico Bailon) is retained in
  `subagent/agents/LICENSE`. Local adaptations use worker-owned supervised jobs/permissions, durable
  literal evidence, explicit business verdicts, a fail-closed local JSON Schema subset, bounded
  byte-tree workspace identity and no caching; upstream direct shell spawning, inference/attestation
  levels, and review orchestration are not copied.

`knowledge-search/` is copied/adapted from
[samfoy/pi-knowledge-search](https://github.com/samfoy/pi-knowledge-search) at
`e5f0cfb5230532ae6f74fab8d6e0efed0058c90e` (1.3.8), by Sam Painter, under the MIT license. The
original notice is retained in `knowledge-search/LICENSE`. This version uses our managed settings
and local XDG state, with optional embeddings. Remote Bedrock Knowledge Bases and the AWS SDK
integrations are omitted.

`session-search/` is adapted from `samfoy/pi-session-search` at reviewed commit
`727d18d246fb7f4c47103be6f41e796cb85392b2` (1.6.1), by Sam Painter, under the MIT license; the
original notice is retained in `session-search/LICENSE`. The parser, summary helpers, FTS5 probe,
keyword index behavior, and embedding provider interfaces are adapted from the reviewed source. The
Nix package builds an ESM worker bundle and invokes it with the package-pinned Node runtime because
Pi's native runtime is Bun. Repository adaptations add canonical Pi session-root discovery, exact
PAE worker-identity gates, XDG state namespacing/NFS and symlink checks, bounded streaming reads,
transactional cross-process deduplication, managed settings, and fail-soft keyword fallback.
Upstream generated bundles, AWS integrations, skills, docs, and interactive setup are omitted; see
`session-search/README.md` for supported installation details.

Local adaptations provide headless/RPC collection, bounded Paseo snapshots, native settings
dialogs/lightweight progress rendering in place of pi-tui-kit, module integration, and tests. Test
imports/cleanup were adapted to Bun. Upstream source is not imported at runtime; generated bundles
and the toolkit's unrelated dependencies are not included.
