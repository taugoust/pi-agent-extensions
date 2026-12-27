# Installation and composition

[Catalogue](../README.md) · [Detailed reference](reference.md)

## Home Manager: selected extensions

In your flake inputs:

```nix
pi-agent-extensions = {
  url = "github:taugoust/pi-agent-extensions";
  inputs.nixpkgs.follows = "nixpkgs";
};
```

Pass that input into your Home Manager configuration (for example through `extraSpecialArgs`),
import `pi-agent-extensions.homeManagerModules.default`, and select extensions:

```nix
{ pi-agent-extensions, ... }:
{
  imports = [ pi-agent-extensions.homeManagerModules.default ];
  programs.pi = {
    enable = true;
    extensions = {
      background-job.enable = true;
      subagent.enable = true;
      slow-mode = { enable = true; enabledByDefault = false; };
      stamp = { enable = true; visibleByDefault = false; };
    };
    skills.github-repo-search.enable = true;
  };
}
```

The module installs its pinned Pi unless `programs.pi.package = null` (use an independently
installed compatible Pi), or you select another package. Enabling Pi alone does not enable every
extension. Account/status options are named `extensions.accounts` and `extensions.usage`, whereas
the bundle registry uses `openai-accounts` and `openai-usage`.

The flake declares `aarch64-darwin`, `x86_64-darwin`, `aarch64-linux`, and `x86_64-linux` outputs.
That does not make platform-specific features portable: native TUI workers require Linux; appearance
sync and Apple Reminders require macOS. Headless execution cannot display terminal-only dialogs.
Runtime and SDK compatibility must be checked when substituting a different Pi package.

## Build a package manifest

```nix
let
  tools = pi-agent-extensions.lib.mkExtensionBundle {
    inherit pkgs;
    name = "pi-local-tools";
    extensions = [ "fetch" "pdf" "questionnaire" ];
    skills = [ "github-repo-search" ];
  };
in tools
```

`tools` is a store directory with a `package.json` Pi manifest. Add the derivation to
`programs.pi.packages`, or its absolute path to Pi's native `packages` array when not using Home
Manager. Do not load the same extension both from that package and the module's discovery directory.

`lib.availableExtensions` and `lib.availableSkills` enumerate registry names. Unknown names are
rejected. `sandbox` adds `subagent`; either adds `subagent-finalizer`. Shared runtime files are
copied automatically. Optional upstream entries require their corresponding flake inputs. `prompts`
and `themes` are manifest paths supplied by the caller, not an automatic external-resource
installer.

`packages.<system>.default` (also `.extensions`) selects local extensions, supported pinned
extensions and registered skills. The source-only optional MCP adapter is not auto-loaded; select it
explicitly only when supplying its runtime dependencies. `packages.<system>.pi` is the Pi executable
package; the two are not interchangeable.

### Source packages are not dependency closures

The bundle builder copies extension sources, selected skill directories, and shared runtime files.
It does not run npm/Bun, resolve imports, or add executable dependencies to Pi's PATH. A manifest
entry is not proof that all runtime dependencies are packaged.

The Home Manager module supplies Node/tmux for `background-job` and native `subagent` workers and
Poppler/ImageMagick for `pdf`, and has extension-specific packaging for integrations. Read
[the module](../nix/module.nix) before assuming a custom bundle has the same closure. Runtime
packages or generated assets already present in a source tree are not a reproducible
dependency-installation strategy.

Accounts include their reviewed vendored locking dependencies, BTW includes its generated terminal
artifact, and Fast Mode has a package-owned defaults/operator integration. Source-only external MCP
adapter installation still needs its declared npm runtime dependencies; enabling a source manifest
does not install those dependencies. Fetch can degrade without optional Readability dependencies,
but that does not imply arbitrary missing imports are safe. External utilities such as `direnv`,
SSH, GitHub's `gh`, and skill-specific tools must be available where execution occurs. AgentSH
supervision does not implicitly supply native binaries.

## Non-Nix installation

Pi's package workflow can load the repository:

```sh
pi install git:github.com/taugoust/pi-agent-extensions
```

This follows the repository's Pi manifest rather than Home Manager's opt-in options. Review that
manifest and dependency requirements before use. Manual source installation is also described in the
[reference](reference.md#installation); preserve sibling `shared/` imports and extension-specific
assets rather than copying a single entry point indiscriminately. Avoid installing another copy into
a discovery directory when a package already provides it.

## Upgrade floor

Older controllers, workers and their records are not supported after the upgrade floor (#1033).
Deploy, stop every Pi and Paseo, run the migration once, then start them again. The host maintenance
timer starts Pi, so stop it and its service first and start the timer again after the migration
succeeds.

```sh
systemctl --user stop pi-host-maintenance.timer pi-host-maintenance.service
node "$PI_CODING_AGENT_DIR/extensions/shared/upgrade-floor.ts" &&
  systemctl --user start pi-host-maintenance.timer
```

It needs `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, `PI_TUI_WORKER_STATE_ROOT` and
`XDG_STATE_HOME`, and a configured saved Goal store. It refuses and changes nothing while any Pi,
Paseo or a job runner outside a systemd unit is alive, or while a saved Goal still points at an old
RPC task. It holds the job store and worker state locks while it runs. It removes background jobs
without a systemd unit, old adopted-pane jobs, directory locks and tombstones, headless groups with
their workers and owner locks, file-shaped owner locks, old RPC tasks and child agent directories,
old background groups, the old saved Goal catalog and the old global Goal file. It converts old
current-Goal checkpoints (ordered queues are cleared, budgets without the explicit flag get it) in
session files and Goal run files. It prints each retired record, and whether its result was unread.
Last it publishes the memberships of retained worker groups, background jobs and worktree records.
Pi refuses to open retained records without them. Worktrees are never touched.

## Configuration

Use the [Nix API reference](../nix/README.md) for native settings/models, package composition, the
agent directory, external skills and supported extension defaults. Named typed options remain
available for common controls, including idle thresholds, model defaults and display visibility.

```nix
programs.pi = {
  settings = { defaultProvider = "openai-codex"; defaultModel = "gpt-6.1-sol"; };
  extensions = {
    stamp = { enable = true; visibleByDefault = false; settings.showSeconds = true; };
    workflows = { enable = true; settings.goal.continuationLimits.automaticTurns = null; };
    btw = { enable = true; settings.terminal.layout = "right-pane"; };
  };
};
```

For extensions, the preference order is **built-ins < declarative defaults < mutable user
preferences < session overrides**. Supported defaults are read from `defaults/<canonical-name>.json`
in the native agent directory; runtime preferences remain writable and are not moved into the Nix
store. See the [configuration coverage reference](configuration.md).

Native `settings.json` and `models.json` have an explicit ownership choice.
`nativeConfigMode = "managed"` is immutable and `/settings` changes cannot persist into those
generated files. The optional `"mutable"` mode seeds missing files only; existing files, symlinks
and runtime preferences are untouched. It is not a second continuously reconciled credential or
configuration store, and later defaults do not overwrite existing user settings. No state or
credential migration occurs automatically.

Never put OAuth tokens, API keys, or private account state in Nix expressions or store-generated
defaults: store paths are not a secret store. Keep mutable credentials in Pi's supported private
runtime storage. Supervisor policy and approvals remain owned by AgentSH, not by preference files.
