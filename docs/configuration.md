# Configuration

[Overview](../README.md) · [Nix API](../nix/README.md) · [Installation](installation.md)

The Home Manager module writes `defaults/<name>.json` for each extension you enable. Set options
under `programs.pi.extensions.<name>`. The `settings` attribute takes the same JSON fields as the
extension's preference file. Named options, where they exist, are typed shortcuts for those fields.

```nix
programs.pi.extensions.stamp = {
  enable = true;
  visibleByDefault = true;
  settings.hourCycle = "12h";
};
```

## Precedence

Later sources win:

1. Built-in defaults
2. Nix defaults in `defaults/<name>.json`
3. Your preference file in the agent directory
4. Session overrides from commands

Objects merge key by key. Arrays, plain values and `null` replace the earlier value. Environment
variables that an extension already reads win over all of these. Commands write to your preference
file, not to the Nix defaults. Changing a Nix default keeps any value you set yourself.

Preference files live in the agent directory, which is `~/.pi/agent` or `PI_CODING_AGENT_DIR`. Older
file locations from earlier releases are still read but not moved. Native Pi files such as
`settings.json` follow their own rules, described in
[native Pi configuration](../nix/README.md#native-pi-configuration-and-ownership).

## Extension settings

Each extension needs `enable = true`, or another extension that depends on it. Sandbox pulls in
subagent, for example. The options `accounts` and `usage` configure `openai-accounts` and
`openai-usage`. The linked source files list the accepted values.

### stamp

`extensions.stamp.settings` writes `pi-stamp.json` ([schema](../stamp/settings.ts)).

- `hourCycle`, default `"24h"`: clock format, `"24h"` or `"12h"`.
- `showSeconds`, default `true`: show seconds in times.
- `dateContext`, default `"day-change"`: when to add the date. Also `"always"` or `"never"`.
- `locale`, default `"invariant"`: locale for dates and numbers.
- `timeZone`, default `"local"`: time zone for stamps.
- `responseTiming`, default `"duration"`: response timing. Also `"off"` or `"detailed"`.
- `showOutputThroughput`, default `false`: show output tokens per second.
- `assistantMetadata`, default `"compact"`: model details on replies. Also `"off"` or `"expanded"`.
- `showExactTimeline`, default `true`: show exact timeline points in the expanded view.
- `showThinkingLevel`, default `true`: show the thinking level.
- `showCompactAbnormalOutcome`, default `true`: mark errors and aborts in compact metadata.
- `showCostSinceUser`, default `false`: show cost since the last user message.
- `showTimeSinceUser`, default `false`: show time since the last user message.
- `toolStamps`, default `true`: stamp tool calls as well as messages.

`extensions.stamp.visibleByDefault`, default `false`, writes `stamp-display.json`. It shows stamps
at session start. `/stamp show` and `/stamp hide` change only the current session. Stamps are
collected either way.

### progress

`extensions.progress.settings` writes `pi-progress.json` ([schema](../progress/settings.ts)).

- `enabled`, default `true`: show the progress widget.
- `displayMode`, default `"adaptive"`: also `"expanded"` or `"collapsed"`.
- `showCompleted`, default `true`: list completed items.
- `maxVisibleItems`, default `null`: item limit from 1 to 50. `null` means no limit.
- `showProgress`, default `true`: show the completion count.

### workflows

`extensions.workflows.settings.goal` writes `pi-goal.json`
([schema](../workflows/goal/settings.ts)).

- `rpc.enabled`, default `false`: expose Goals over RPC.
- `continuationLimits.automaticTurns`, default `null`: limit on automatic Goal turns.
- `continuationLimits.noProgressTurns`, default `null`: limit on turns without progress.

`null` means unlimited. Per-goal limits win over these. The limits also have named options under
`extensions.workflows.goal.continuationLimits`.

The experimental pi-auto coordinator backend is disabled by default. Opt in with
`programs.pi.extensions.workflows.goal.experimental.piAutoCoordinator = true;` to select it for new
saved coordinator Goal launches. Existing attempts retain their recorded backend across pause,
reload and Resume; changing this option does not change or bypass their lifecycle or completion
checks. The native executor remains the default. Saved Goals accept an optional `repos` list of
canonical Git roots at create/update; omission defaults only to the repository containing the owner
Pi cwd. A container cwd requires explicit roots. Sibling repositories are never auto-discovered, and
a linked attempt's roots cannot be widened on Resume.

`extensions.workflows.settings.worktree` writes `pi-worktree.json`
([schema](../workflows/worktree/settings.ts)). Its only field is `worktreeRoot`, default
`~/.worktrees`. It takes an absolute path or one starting with `~/`.

### btw

`extensions.btw.settings.terminal` writes `pi-btw.json` for the terminal side chat
([schema](../btw/candidate/settings.ts)).

- `model`: side chat model. Defaults to the session model.
- `thinkingLevel`: side chat thinking level. Defaults to the session level.
- `rememberThinkingLevelChanges`, default `true`: save thinking level changes made in the chat.
- `fullscreenCopyOnSelect`, default `true`: copy selected text in the fullscreen layout.
- `layout`, default `"fullscreen"`: also `"left-pane"` or `"right-pane"`.
- `sidePaneRatio`, default `0.5`: pane width from 0.2 to 0.8.
- `keybindings`: overrides for the chat shortcuts.

`extensions.btw.model`, default `"cheap"`, writes `btw.json` for the Paseo side chat. The same field
is available as `extensions.btw.settings.paseo.model`. It does not change the terminal model.

### idle-context-warning

Named options or `.settings` write `idle-context-warning.json`
([reader](../idle-context-warning/index.ts)).

- `idleMinutes`, default `30`: idle time before the warning, from 1 to 1440.
- `contextPercent`, default `20`: minimum context use for the warning, from 1 to 100.
- `cheapCompactionModel`, default `"cheap"`: model for idle compaction. `null` uses normal Pi
  compaction.

### memory

`extensions.memory.consolidationModel`, default `"cheap"`, and `extensions.memory.autoLearn`,
default `true`, write `defaults/memory.json`. Raw `extensions.memory.settings` values override these
named options and merge with the writable `memory.json` preference file.

Memory is available only in the main interactive session. Automatic learning starts after at least
three genuine human turns, then waits until the agent has settled and been idle for 30 seconds. Busy
agent work or queued activity postpones it. Set `autoLearn = false` to disable automatic learning;
`/memory learn` remains available for manual learning. The pending-candidate count is shown as a
status hint. Every candidate still requires human review: `/memory review` lets you accept, edit,
reject or forget it. Accepted facts and lessons can be recalled in later main-session prompts.
SQLite state is stored under `$XDG_STATE_HOME/pi-memory/memory.db`, falling back to
`~/.local/state/pi-memory/memory.db`. Shutdown is nonblocking and does not trigger model
consolidation.

### subagent

Named options or `.settings` write `subagent.json` ([reader](../subagent/config.ts)).

- `defaultModel`, default `"cheap"`: model for new subagents.
- `defaultThinkingLevel`, default `"low"`: thinking level unless the task model sets one.

### Model tiers

`programs.pi.modelTiers` writes `model-tiers.json` ([reader](../shared/model-tiers.ts)). It sets the
`cheap`, `expensive` and `superintelligence` model IDs per provider. Unset tiers keep the built-in
models. See [model tiers](reference.md#model-tiers) for the built-in table.

### slow-mode

`extensions.slow-mode.enabledByDefault`, default `false`, writes `slow-mode.json`
([reader](../slow-mode/index.ts)). It starts each session with the review gate on. `/slow-mode`
changes the current session.

### cache-hit-monitor

`extensions.cache-hit-monitor.visibleByDefault`, default `false`, writes
`cache-hit-monitor-display.json`. It shows the widget at session start. `/cache-hit-monitor` changes
the current session. Cache data is collected either way.

### permission-gate

`extensions.permission-gate.settings` writes `permission-gate.json`. Its only field is `timeoutMs`,
default `300000` (five minutes). It sets how long a permission prompt waits.

### sandbox

`extensions.sandbox.classifierModel`, classifier prompt options or `.settings` write `sandbox.json`
([validation](../sandbox/settings.ts)).

- `autoApprovals`, default `true`: let a model answer AgentSH approvals.
- `classifierModel`, Nix default `"cheap"`: model that judges approvals. It takes a tier, a model ID
  or `provider/model`. Unset or `null` uses the session model.
- `classifierFallbackModels`, default `[]`: models to try when a request fails or times out.
- `classifierTimeoutMs`, default `20000`: time limit for each classifier attempt.
- `classifierPromptFile`, default unset: full prompt replacement. Unset uses the fixed shipped
  [template](../sandbox/classifier-prompt.md) composed with the three slots below. A missing, empty
  or unreadable file warns and falls back to the composed default. The Nix option `classifierPrompt`
  writes its text to the store and sets this path. A replacement bypasses all slots.
- `classifierEnvironmentFile`, default unset: environment and trust-boundary policy slot; shipped
  default: [classifier-environment.md](../sandbox/classifier-environment.md).
- `classifierBlockCategoriesFile`, default unset: categories to block absent explicit authorization;
  shipped default: [classifier-block-categories.md](../sandbox/classifier-block-categories.md).
- `classifierAllowExceptionsFile`, default unset: narrow permitted exceptions; shipped default:
  [classifier-allow-exceptions.md](../sandbox/classifier-allow-exceptions.md).

The Nix options `classifierEnvironment`, `classifierBlockCategories`, and
`classifierAllowExceptions` replace only their corresponding slots and write their text to the
store. All three default to `null`. Their matching `PI_AGENTSH_CLASSIFIER_*_FILE` environment
variables and `sandbox.json` `*File` fields select files instead; environment values take
precedence. Missing, empty or unreadable slot files warn and fall back to that slot's shipped
default. If a required shipped policy file is also unavailable, the classifier asks about every
request. The fixed template interprets policy: it evaluates real effects, applies block categories,
then exceptions, then user intent, and finally decides. It treats questions as non-directives and
agent-authored task text as non-authoritative. Authorization applies to effects and scale, not just
the broad goal; judge safety from the user's request and concrete action rather than command names.

The classifier sees up to eight recent user messages and sixteen recent tool calls, oldest first.
Each message or tool argument payload is limited to 4 KiB, and the transcript is limited to 24 KiB.
Truncation is explicit. Assistant prose, reasoning, summaries and tool results are excluded.
Subagent requests use the human user's root-session messages, with the delegated task separately
marked as agent-authored context rather than authorization. When a nested child's task or tool
history is unavailable at the root relay, `subagent_context` explicitly marks it unavailable and the
classifier judges the action against human intent alone. Forwarding that context is tracked in
[#227](https://github.com/taugoust/pi-agent-extensions/issues/227).

The file also takes the timeout, reconnect, approval and debug values listed in the validation
source. Each one matches a `PI_AGENTSH_*` environment variable, which wins when set.

### openai-fast-mode

`extensions.openai-fast-mode.settings` writes `extensions/pi-openai-fast-mode/config.json`
([loader patch](../nix/pi-openai-fast-mode/managed-defaults.patch)). Its only field is `enabled`,
default `false`. `/fast` still toggles it.

### Quiet state

`quietState.enable`, default `true`, turns on quiet background-state delivery. The
`PAE_QUIET_STATE_DISABLED` environment variable wins over it.

### knowledge-search

Search local Markdown and text files with `knowledge_search`, and read notes with `kb_read`. Nothing
is indexed until you set directories. Keyword search needs no API key or embedding server. See
[Knowledge search](../knowledge-search/README.md) for the full settings and command reference.

```nix
programs.pi.extensions.knowledge-search = {
  enable = true;
  directories = [ "/home/theo/Notes" ];
  extensions = [ ".md" ".txt" ];
  exclude = [ ".git" "node_modules" ".obsidian" ".trash" ];
  overview.inject = true;
  embedding = null; # keyword search only
};
```

Named options and `.settings` write `defaults/knowledge-search.json`. Unlike extensions with mutable
preferences, this extension reads only these defaults. It never runs interactive setup or edits
configuration. `directories` defaults to `[]`. `extensions` and `exclude` default to the values
above. `dimensions` defaults to `1536`.

`overview` also takes `maxDepth` (default `2`), `maxFoldersPerDir` (`20`) and `maxKeywordsPerFolder`
(`5`). For embeddings, set `embedding.type` to `openai`, `openai-compatible` or `ollama`, with the
provider's model and endpoint. `embedding.apiKeyEnv` names an environment variable; never put a key
in Nix settings. Provider failures leave keyword search available. Enabling a remote embedder sends
note chunks and search queries to that provider.

For a local Ollama instance, for example:

```nix
programs.pi.extensions.knowledge-search = {
  enable = true;
  directories = [ "/home/theo/Notes" ];
  dimensions = 768;
  embedding = {
    type = "ollama";
    model = "nomic-embed-text";
    url = "http://localhost:11434";
  };
};
```

Choose dimensions that match your embedding model. Use `/knowledge-reindex` after editing notes, and
`/knowledge-overview` to request a fresh directory summary.

Keep `XDG_STATE_HOME` on local disk. The index lives under `pi/knowledge-search` there, outside the
notes and agent directory. NFS index paths are rejected. Notes themselves may live on NFS.

### session-search

Enable `session-search` to search previous Pi sessions with `session_search`, `session_list`, and
`session_read`. It is disabled by default. Keyword search uses SQLite FTS5 and needs no provider.
Optional `embedding` settings enable hybrid semantic search; provider errors fall back to keyword
results. Remote providers receive bounded session text and search queries. Never put API keys in Nix
settings; configure `apiKeyEnv` instead. The recent-session primer is off by default and can be
enabled with `primer.enabled = true`.

```nix
programs.pi.extensions.session-search = {
  enable = true;
  primer.enabled = false;
  embedding = null;
};
```

Session discovery follows Pi's active `SessionManager` directory and archive path, including custom
agent directories. Search state is namespaced by the canonical session roots under
`$XDG_STATE_HOME/pi/session-search`; NFS state and symlinked SQLite database files are rejected. The
index runs in a separate Node process because Pi's native executable uses Bun. Only interactive TUI
sessions without PAE worker/coordinator identity markers register search tools or start indexing.

### Extensions without settings

Fetch, SSH, questionnaire and similar extensions only need `enable`. Their inputs come from tool
calls. `/usage` runs on demand and has no widget to configure.

## Not configurable here

Worker launch, supervision, policy, credentials, sockets and worker identities belong to the host
and package setup. They are not JSON preferences.

The Paseo bridge has its own
[Nix module](https://github.com/taugoust/paseo-bridge-pi/blob/main/nix/README.md). Use it instead of
setting its environment variables by hand. Paseo itself is configured on the host.

## Reloads and snapshots

Nix activation installs code and defaults. Running Pi processes keep what they loaded until you
reload resources or start a new session. A new Pi executable needs a new process. Activation does
not switch accounts, resume Goals or restart workers.

Isolated launchers can copy the public settings into another agent directory:

```sh
node <bundle>/shared/snapshot-extension-settings.mjs SOURCE_AGENT_DIR DEST_AGENT_DIR
```

The [manifest](../shared/extension-config-manifest.json) lists the files it copies. It skips
credentials, accounts, sessions, sockets and identities. A missing source file removes its copy.
Changes made in a snapshot stay there.
