{
  self,
  lib,
  pi-mcp-adapter ? null,
  pi-openai-fast-mode ? null,
}:

{
  pkgs,
  name ? "pi-extension-bundle",
  version ? "0.1.0",
  extensions ? [ ],
  skills ? [ ],
  prompts ? [ ],
  themes ? [ ],
  packageName ? name,
}:

let
  registry = import ./extension-registry.nix { inherit self pi-mcp-adapter pi-openai-fast-mode; };

  extensionRegistry = registry.extensions;
  skillRegistry = registry.skills;

  selectedExtensions = registry.resolveExtensions extensions;
  hasBackgroundJobs = builtins.elem "background-job" selectedExtensions;
  needsSharedRuntime = lib.any (
    name: builtins.elem name selectedExtensions
  ) registry.sharedRuntimeExtensionNames;
  unknownExtensions = lib.subtractLists (builtins.attrNames extensionRegistry) selectedExtensions;
  unknownSkills = lib.subtractLists (builtins.attrNames skillRegistry) skills;

  extensionEntries = map (
    extName:
    let
      entry = extensionRegistry.${extName};
    in
    if (entry ? requiresInput) && entry.source == null then
      throw "${packageName}: extension '${extName}' requires flake input '${entry.requiresInput}'"
    else
      entry
      // {
        name = extName;
        source =
          if entry ? package then
            pkgs.callPackage entry.package {
              src = entry.source;
            }
          else
            entry.source;
      }
  ) selectedExtensions;

  skillEntries = map (skillName: skillRegistry.${skillName} // { name = skillName; }) skills;

  # Pi Auto bundles carry the `auto` Draft extension. Only they host saved-Goal coordinators.
  isPiAutoBundle = builtins.elem "auto" selectedExtensions;

  worktreeSource = "${self}/workflows/worktree";

  copyExtensionCommands = lib.concatMapStringsSep "\n" (entry: ''
    mkdir -p "$out/$(dirname ${lib.escapeShellArg entry.manifestPath})"
    cp -R ${lib.escapeShellArg entry.source} "$out/${entry.manifestPath}"
    chmod -R u+rwX "$out/${entry.manifestPath}"
  '') extensionEntries;

  copySkillCommands = lib.concatMapStringsSep "\n" (entry: ''
    mkdir -p "$out/$(dirname ${lib.escapeShellArg entry.manifestPath})"
    cp -R ${lib.escapeShellArg entry.source} "$out/${entry.manifestPath}"
    chmod -R u+rwX "$out/${entry.manifestPath}"
  '') skillEntries;

  manifest = {
    name = packageName;
    inherit version;
    type = "module";
    keywords = [ "pi-package" ];
    pi = lib.filterAttrs (_: value: value != [ ]) {
      extensions = map (
        entry: entry.manifestPath + lib.optionalString (entry ? entrypoint) "/${entry.entrypoint}"
      ) extensionEntries;
      skills = map (entry: entry.manifestPath) skillEntries;
      inherit prompts themes;
    };
  };
in
if unknownExtensions != [ ] then
  throw "${packageName}: unknown pi extension(s): ${lib.concatStringsSep ", " unknownExtensions}"
else if unknownSkills != [ ] then
  throw "${packageName}: unknown pi skill(s): ${lib.concatStringsSep ", " unknownSkills}"
else
  pkgs.runCommand name { } ''
    set -euo pipefail
    mkdir -p "$out"

    ${copyExtensionCommands}
    ${lib.optionalString needsSharedRuntime ''
      cp -R ${self}/shared "$out/shared"
      chmod -R u+rwX "$out/shared"
    ''}
    # Subagent worktree and saved-Goal helpers import these implementation modules without
    # requiring the workflows extension to be enabled in a narrow bundle.
    ${lib.optionalString
      (
        lib.elem "subagent" selectedExtensions
        && !(lib.elem "workflows" selectedExtensions)
        && !isPiAutoBundle
      )
      ''
        mkdir -p "$out/workflows/worktree"
        cp ${worktreeSource}/git.ts ${worktreeSource}/settings.ts "$out/workflows/worktree/"
        mkdir -p "$out/workflows/goal"
        for file in delegated-goals delegated-goal-machine \
          delegated-goal-control delegated-goal-transitions goal-story goal-story-machine \
          goal-planning goal-recovery-receipts human-goal-forget \
          goal-diagnostics goal-review saved-goal-tasks taskwarrior-goal-backend; do
          cp "${self}/workflows/$file.ts" "$out/workflows/"
        done
        cp ${self}/workflows/taskwarrior-transaction.mjs "$out/workflows/"
        cp ${self}/workflows/goal/prs.ts ${self}/workflows/goal/pr-record-machine.ts \
          ${self}/workflows/goal/accounting.ts ${self}/workflows/goal/wait.ts \
          ${self}/workflows/goal/continuation-machine.ts \
          ${self}/workflows/goal/completion-summary.ts \
          ${self}/workflows/goal/host-publication-gate.ts \
          ${self}/workflows/goal/repositories.ts "$out/workflows/goal/"
      ''
    }
    # A Pi Auto bundle also runs the saved-Goal coordinator on the host. Its goal worker
    # loads workflows and progress at runtime, and its account enforcement loads the
    # openai-accounts store. Ship that code without adding those extensions to the manifest.
    ${lib.optionalString
      (
        lib.elem "subagent" selectedExtensions
        && !(lib.elem "workflows" selectedExtensions)
        && isPiAutoBundle
      )
      ''
        mkdir -p "$out/workflows"
        cp -R ${self}/workflows/. "$out/workflows/"
        ${lib.optionalString (!(lib.elem "progress" selectedExtensions)) ''
          mkdir -p "$out/progress"
          cp -R ${self}/progress/. "$out/progress/"
        ''}
      ''
    }
    ${lib.optionalString
      (
        lib.elem "subagent" selectedExtensions
        && isPiAutoBundle
        && !(lib.elem "openai-accounts" selectedExtensions)
      )
      ''
        mkdir -p "$out/openai-accounts" "$out/openai-accounts/node_modules"
        for file in accounts account-activation account-controls account-store accounts-protocol \
          model-auth-verification oauth oauth-credential-source private-auth-json runtime-auth \
          session-follower session-selection storage; do
          cp "${self}/openai-accounts/$file.ts" "$out/openai-accounts/"
        done
        cp "${self}/openai-accounts/proper-lockfile.d.ts" "$out/openai-accounts/"
        cp -R "${self}/openai-accounts/node_modules/proper-lockfile" \
          "$out/openai-accounts/node_modules/proper-lockfile"
        cp -R "${self}/openai-accounts/node_modules/graceful-fs" \
          "$out/openai-accounts/node_modules/graceful-fs"
        cp -R "${self}/openai-accounts/node_modules/signal-exit" \
          "$out/openai-accounts/node_modules/signal-exit"
      ''
    }
    # Retention shares the job store's owner-qualified lock implementation.
    # Include its helper closure without registering the background-job extension.
    ${lib.optionalString (builtins.elem "subagent" selectedExtensions && !hasBackgroundJobs) ''
      mkdir -p "$out/background-job"
      for file in store tmux external-pane runtime-path types; do
        cp "${self}/background-job/$file.ts" "$out/background-job/"
      done
    ''}
    # Shared goal/progress projections need the state helper, not the progress
    # extension entrypoint or its autoload registration.
    ${lib.optionalString
      (
        (
          lib.elem "workflows" selectedExtensions
          || (lib.elem "subagent" selectedExtensions && !isPiAutoBundle)
        )
        && !(builtins.elem "progress" selectedExtensions)
      )
      ''
        mkdir -p "$out/progress"
        cp ${self}/progress/progress-state.ts "$out/progress/progress-state.ts"
      ''
    }
    # Workflows imports the pure canonical-name policy via shared ownership
    # helpers. Copy only that module; do not enable/autoload subagent.
    ${lib.optionalString
      (lib.elem "workflows" selectedExtensions && !(lib.elem "subagent" selectedExtensions))
      ''
        mkdir -p "$out/subagent"
        cp ${self}/subagent/tui-names.ts "$out/subagent/tui-names.ts"
      ''
    }
    ${copySkillCommands}

    cat > "$out/package.json" <<'EOF'
    ${builtins.toJSON manifest}
    EOF
  ''
