# Home Manager composition API

Import `inputs.pi-agent-extensions.homeManagerModules.default`. The module owns extension source
assembly; consumers should not enumerate internal TypeScript files. `programs.pi.enable` enables the
module, not every extension.

The following is a composition fragment: `bridgePackage`, `otherPackage` and `nixbotPackage` are
derivations supplied by the consumer. Substitute your actual provider/model IDs and local
context-file paths.

```nix
programs.pi = {
  enable = true;
  # package = pkgs.pi-supervised; # null installs no executable
  agentDir = ".pi/agent"; # relative to home; also sets PI_CODING_AGENT_DIR
  settings = {
    defaultProvider = "openai-codex";
    defaultModel = "gpt-6.1-sol";
    defaultThinkingLevel = "low";
    theme = "light/dark";
  };
  models.providers.openai.modelOverrides."gpt-6-astra".contextWindow = 1000000;
  keybindings = { }; # native keybindings.json object
  mcp = { }; # native mcp.json object
  extraSkills.nixbot-cli = "${nixbotPackage}/share/skills/nixbot-cli";
  packages = [
    bridgePackage
    { source = otherPackage; extensions = [ "extensions/*.ts" ]; skills = [ ]; }
  ];
  contextFiles = {
    "AGENTS.md".source = ./AGENTS.md;
    "APPEND_SYSTEM.md".text = "Keep changes focused.";
  };
  extensions = {
    auto.enable = true;
    workflows = {
      enable = true;
      goal.continuationLimits = {
        automaticTurns = null; # unlimited (default), or a positive integer
        noProgressTurns = null; # unlimited (default), or a positive integer
      };
    };
    sandbox.enable = true; # includes subagent and its finalizer
    subagent.defaultModel = "cheap";
    idle-context-warning = {
      enable = true;
      idleMinutes = 30;
      contextPercent = 20;
    };
    memory = {
      enable = true;
      autoLearn = true;
      consolidationModel = "openai-codex/gpt-6-luna";
      settings = { };
    };
    openai-fast-mode = {
      enable = true;
      settings.enabled = false;
    };
  };
  skills.github-repo-search.enable = true;
};
```

## Claude bridge package

Use `inputs.pi-agent-extensions.packages.${pkgs.stdenv.hostPlatform.system}.pi-claude-bridge` for
the Claude Code provider package. Add it to `programs.pi.packages` as needed. The non-flake
`pi-claude-bridge` input is pinned in this repository's `flake.lock`. Update it with
`nix flake update pi-claude-bridge`, then update `npmDepsHash` in `nix/pi-claude-bridge/default.nix`
if its dependencies changed. The `pi-claude-bridge` flake check builds the package and runs its
installation checks. Consumer repositories own host settings and credentials, not the bridge source
pin.

## Native Pi configuration and ownership

| Option              | Default                                                          | Meaning                                                                                                                  |
| ------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `enable`            | `false`                                                          | Enable installation and configuration.                                                                                   |
| `package`           | declared `null`; flake's Pi package via `mkDefault` when enabled | Executable added to `home.packages`; explicit `null` disables this.                                                      |
| `agentDir`          | `.pi/agent`                                                      | Home-relative global agent directory; no `..`. The launcher must respect `PI_CODING_AGENT_DIR`.                          |
| `nativeConfigMode`  | `"managed"`                                                      | `managed` links native files read-only; `mutable` seeds absent files once on activation.                                 |
| `quietState.enable` | `true`                                                           | Emit `defaults/quiet-state.json` with `{ enabled = ...; }`; the runtime environment kill switch remains higher priority. |
| `settings`          | `null`                                                           | Native `settings.json` object, including arbitrary supported native settings.                                            |
| `models`            | `null`                                                           | Native `models.json` object, including provider/model declarations.                                                      |
| `keybindings`       | `null`                                                           | Native `keybindings.json` object.                                                                                        |
| `mcp`               | `null`                                                           | Native `mcp.json` object; never put literal credentials here.                                                            |
| `extraSkills`       | `{}`                                                             | Additional skill source directories keyed by safe skill names; recursive resource links under `agentDir/skills`.         |
| `packages`          | `[]`                                                             | Additive native package declarations: source strings, derivations, or `{ source = ...; ...filters }`.                    |
| `contextFiles`      | `{}`                                                             | Markdown filenames relative to `agentDir`; exactly one of `source` or `text`.                                            |

`settings.packages` and `packages` concatenate and deduplicate. Derivations are converted to
absolute store paths, including a filter object's `source`. Relative source strings retain Pi's
semantics: relative to the containing settings file, **not** the Nix source file. Use a derivation
or absolute source for reusable packages. Context files cannot occupy reserved extension, skill, or
defaults directories.

The four native JSON options (`settings`, `models`, `keybindings`, `mcp`) default to `null`, leaving
their existing files unmanaged. An explicit object (including `{}`) opts that file into the selected
ownership mode. Adding `packages` also opts in `settings.json`. Merely enabling extensions does not
take ownership of existing native configuration. Inspection copies for selected files appear under
`defaults/<native-name>.json`. Auth/account/credential files are excluded.

**Managed mode is intentionally immutable.** Pi can apply an in-memory settings change but cannot
persist it into a Nix-store-backed `settings.json`; UI save operations may fail with `EROFS`. This
mode preserves declarative native configuration, not writable native preferences. Do not promise
persistence.

Opt into `nativeConfigMode = "mutable"` for writable native JSON files. Activation **only seeds
missing files once**. Every existing native file is left untouched, including invalid JSON and
non-object JSON. No merge, update, package addition, or removal is applied to an existing file.
Changed declarations take effect only when seeding a missing file, not through reconciliation or a
runtime defaults loader. Manage subsequent changes through Pi or edit the writable file.

A completed temporary file is published with an atomic non-replacing hard link; a concurrent native
save that creates the destination wins without being replaced. The helper never reads or overwrites
existing preferences and therefore does not participate in Pi's native writer-lock protocol.

Existing symlinks (including dangling links and a previous managed-mode generation) are left
untouched with a warning. No automatic migration, move, or backup of user settings/state/credentials
occurs. Review the existing configuration and remove the old declarative owner before a deliberate
migration to mutable mode. Both modes expose configured native documents under
`defaults/<native-name>.json` for inspection; native Pi does **not** load these files by itself.
Switching `agentDir` does not move existing files or state.

When adopting this API, remove equivalent consumer `home.file` declarations for `settings.json`,
`models.json`, `keybindings.json`, `mcp.json`, context files, extension sources and managed
extension defaults. Keep unrelated bridge/package declarations. No launcher arguments, supervisor
policy, or credential files are rewritten by this module. The selected consumer executable package
supplies the trusted child-launcher integration; public extension preferences cannot replace that
launcher or relax its policy.

## Host maintenance

Pi sessions clean up only their own workers and jobs. Retained work of sessions that are gone is
expired by one host-wide pass. The module declares the `pi-host-maintenance` user service and its
timer by default. This needs `package`. Otherwise set `hostMaintenance.enable = false`. The service
starts that Pi offline, without a session and with only the bundle's `shared/host-maintenance.ts`
extension. It runs one pass and exits without a model turn. A pass that takes longer than five
minutes is stopped.

| Option                        | Default   | Meaning                                                                          |
| ----------------------------- | --------- | -------------------------------------------------------------------------------- |
| `hostMaintenance.enable`      | `true`    | Declare the service and timer.                                                   |
| `hostMaintenance.interval`    | `"15min"` | Time between the end of one pass and the start of the next.                      |
| `hostMaintenance.environment` | `{}`      | Extra environment, such as `PI_TUI_WORKER_STATE_ROOT` when Pi uses a custom one. |

A pass holds `state/host-maintenance.lock` in the agent directory, so passes never overlap.

## Extension settings

Every registry extension has `extensions.<option>.enable` (default `false`) and
`extensions.<option>.settings` (default `{}`), a direct JSON object. All existing option names
remain available. The only aliases are:

| Existing option name | Canonical extension / defaults file                                                                                           |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `accounts`           | `openai-accounts` / `defaults/openai-accounts.json`                                                                           |
| `usage` (legacy)     | `openai-usage` / `defaults/openai-usage.json`; installs `accounts` dependency, no `/usage` command. Prefer `accounts.enable`. |

All others use their option name as the canonical name, including `openai-fast-mode` (installed
source directory `pi-openai-fast-mode`). The full registry list is in `extension-registry.nix`;
`auto` is included.

Named typed options remain compatible:

| Option under `extensions`                   | Default                                                |
| ------------------------------------------- | ------------------------------------------------------ |
| `btw.model` (Paseo only)                    | `${subagent.defaultProvider}/${subagent.defaultModel}` |
| `stamp.visibleByDefault`                    | `false`                                                |
| `cache-hit-monitor.visibleByDefault`        | `false`                                                |
| `slow-mode.enabledByDefault`                | `false`                                                |
| `idle-context-warning.idleMinutes`          | `30` (1–1440)                                          |
| `idle-context-warning.contextPercent`       | `20` (1–100)                                           |
| `idle-context-warning.cheapCompactionModel` | `"cheap"`                                              |
| `sandbox.classifierModel`                   | `"cheap"` (null uses the session model)                |
| `sandbox.classifierPrompt`                  | `null` (uses the shipped classifier prompt)            |
| `subagent.defaultModel`                     | `"cheap"`                                              |
| `subagent.defaultThinkingLevel`             | `"low"`                                                |

Generated defaults recursively merge **named options, then `.settings`**; explicit raw settings win.
The file contains the resulting object directly, without a `settings` wrapper. Runtime loaders merge
managed defaults, the user's existing preference file, then runtime overrides. Arrays/scalars
replace rather than concatenate. Existing extension preference files remain writable and are never
created, linked, or migrated by the module. Extensions without a configuration loader ignore their
empty/default settings file; raw JSON does not create new runtime features or replace schema
validation.

`extensions.memory.consolidationModel` defaults to `"openai-codex/gpt-6-luna"` and
`extensions.memory.autoLearn` defaults to `true`. Automatic learning waits for ten genuine human
turns and 30 seconds of settled idle; the higher threshold reduces extraction from one-off requests
and favors durable preferences supported across more conversation. Busy work or queued activity
postpones it. Setting `autoLearn = false` disables only automatic learning, not `/memory learn`. At
40 pending items, idle main-TUI maintenance prepares bounded model reject/merge proposals.
`/memory review` presents source details and the complete batch in one editable human review. Merges
reject their source and keep the target pending. Models cannot accept items. `/memory cancel`
cancels background triage. Pending unreviewed items expire during idle maintenance on startup and
daily. The rollout anchor gives the existing backlog 14 days after upgrade before expiry. Accepted
and deleted items are preserved. A pending-candidate count appears as a status hint. Memory is
main-session only. SQLite state is stored at `$XDG_STATE_HOME/pi-memory/memory.db` (or
`~/.local/state/pi-memory/memory.db` when unset); shutdown is nonblocking and does not trigger
consolidation. These typed options generate `defaults/memory.json`; direct
`extensions.memory.settings` recursively overrides them, and the shared settings loader merges the
result with the local `memory.json` preference document.

BTW defaults are scope-separated: `defaults/btw.json` contains
`{ "paseo": { "model": "..." }, "terminal": {} }` from the legacy typed `btw.model` option.
`extensions.btw.settings.paseo` recursively overrides Paseo configuration;
`extensions.btw.settings.terminal` configures terminal BTW independently. No terminal model is
generated by default, so terminal BTW continues to use the main model. Do not put terminal
configuration at the defaults object's root.

Subagent raw settings accept only `defaultProvider`, `defaultModel`, and `defaultThinkingLevel`.
Effective values (after named/raw merging) must be nonempty strings without whitespace; thinking
must be one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Nix rejects invalid
values rather than allowing a runtime fallback to substitute another model. This API cannot override
its immutable launcher/safety contract.

Fast Mode raw settings accept only `enabled`, with a boolean value. Unsupported keys (including
`targets`) and wrong types are rejected in Nix instead of silently ignored; the package owns
supported targets. Never place secrets, auth material, capabilities, runtime/session IDs, or
transient state in any Nix option: all declared values enter the public Nix store. For native models
use supported environment/command references instead of literal API credentials. Auth/account
storage stays runtime-owned.

### Knowledge search

Enable `extensions.knowledge-search.enable` and set `directories` to the note roots you want
indexed. Its typed options are `directories`, `extensions`, `exclude`, `dimensions`, `overview` and
nullable `embedding`. `.settings` recursively overrides them. See the
[configuration example](../docs/configuration.md#knowledge-search).

The index stays under `$XDG_STATE_HOME/pi/knowledge-search`, not in the Nix store, source tree or
agent directory. Set `XDG_STATE_HOME` to a local filesystem on hosts with NFS homes. The runtime
rejects NFS index paths. Empty directories leave indexing disabled; embeddings are opt-in.

The registry packages the extension's locked npm dependencies through Nix. Narrow bundles include
that closure, so startup never installs dependencies. The host Pi provides its SDK and TypeBox.
`checks.<system>.knowledge-search` exercises the imported code and local integration behavior.

## Awaitable runtime integration APIs

The packaged Pi runtime adds two optional extension APIs without changing legacy `sendUserMessage`
or slash-command behavior:

- `dispatchExtensionCommand(name, args?, { onNotify?, allowDialogs? })` awaits the handler and
  returns `completed`, `failed` with an error message, or `not_found`. Notifications stream to the
  observer and retain local UI delivery; the observer is sealed at settlement. Remote callers can
  set `allowDialogs:false` to reject invisible terminal-only dialogs.
- `submitUserMessage(content, options?)` resolves at Pi's real preflight boundary with
  `{ disposition: "handled" | "queued" | "started" }`, not after generation. Pre-admission errors
  reject instead of becoming false successful submissions. Content normalization and extension
  provenance match the legacy API.

`releaseChecks.<system>.pi-command-feedback` exercises the standalone Bun and Node SDK paths with
isolated credentials/settings, a deterministic offline model, input interception, dialog policy and
no live provider/network calls. Runtime API upgrades need an explicit process restart. Extension
reload alone is insufficient. These APIs do not require any Paseo client changes.

## Source composition

`extension-registry.nix` is the single source of installation names and extension dependencies. Both
Home Manager and `lib.mkExtensionBundle` use its closure:
`sandbox -> subagent -> {subagent-finalizer, background-job}`. The shared runtime is included when
required. Home Manager consumes the generated bundle via recursive file links, keeping containing
directories writable. Fast Mode's package-owned `src` tree is installed this way, so its runtime
`config.json` is not a store symlink; consumers must not assemble six internal source files.

On activation, legacy whole-directory extension links are migrated **before** Home Manager's
collision check, but only for currently declared recursive extension directories (including
canonical aliases and the shared runtime). Ownership requires an exact link into a
`home-manager-files` tree referenced by `oldGenPath` or a retained generation of Home Manager's own
profile. This also supports shared homes whose active generation belongs to another host. No
arbitrary store source, manual link, real directory, or symlinked ancestor is claimed; unresolved
collisions still fail normally. If the owning generation has been deleted from profile history,
migration deliberately fails closed.

The original **links**, not their sources, are moved to private (0700)
`~/.pi-extension-link-backup-*/link-*/original` slots outside autoload paths. Activation prints the
backup directory; `readlink` on each archived link shows its original home-relative suffix. Backups
are retained for manual recovery; to restore, first remove the new declarative owner and move the
archived link back to its original, absent destination. Dry-run mode never creates backups or moves
links. Native preferences, credentials and runtime state are not migrated.

The reusable `packages.<system>.pi-openai-fast-mode` output includes the existing session-scoped
operator control and a package-level loader for `defaults/openai-fast-mode.json`. Its supported
`enabled` boolean is a fallback below the selected writable user/project `config.json`; `/fast`,
`--fast`, and the session-scoped operator keep their existing runtime precedence. Supported targets
remain package-owned. Standalone bundles select this same patched package through registry metadata;
the loader is self-contained and adds no missing shared-module import.

Consumers needing a direct package call can use
`pkgs.callPackage (inputs.pi-agent-extensions + "/nix/pi-openai-fast-mode") { }`. That call defaults
to the fixed-hash npm release; optional `src` accepts a pinned source directory or tarball. Prefer
the flake package output when consuming its pinned upstream input. No npm install, build, or test
phase is involved.

Skills retain `skills.<name>.enable`. `extraSkills.<name> = sourceDirectory` registers additional
resources without modifying the fixed registry. Names must match `[A-Za-z0-9][A-Za-z0-9._-]*` and
cannot collide with an enabled registry skill; traversal, absolute names, and nested paths are
rejected. For example, `extraSkills.nixbot-cli = "${nixbotPackage}/share/skills/nixbot-cli"` links
the whole skill recursively while keeping its containing directory writable.

Bundle resource paths are relative to the bundle root; external Fast Mode explicitly names
`src/index.ts` as its extension entrypoint. Optional upstream inputs must be supplied. The MCP
adapter's upstream source requires non-host npm dependencies; this API does not install npm packages
or turn that source checkout into a dependency-complete package. It is therefore an explicit
source-only selection, excluded from the default catalogue bundle.

`lib.mkExtensionBundle` remains usable independently with `pkgs`, `extensions`, `skills`, `prompts`,
`themes`, `name`, `version`, and `packageName`. `prompts` and `themes` are manifest-relative
resource declarations, not an import/copy API for arbitrary outside files.
