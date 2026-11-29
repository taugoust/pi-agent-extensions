# Unit-level module outputs, not a substitute for real Home Manager integration.
{ self, pkgs }:
let
  inherit (pkgs) lib;
  inherit (import ./module-test-harness.nix { inherit self pkgs; }) evaluate valid;
  absent = evaluate { };
  optedIn = evaluate {
    settings = { };
    models = { };
    keybindings = { };
    mcp = { };
  };
  names = [
    "settings"
    "models"
    "keybindings"
    "mcp"
  ];
  memoryDefaults = evaluate { extensions.memory.enable = true; };
  memoryOverride = evaluate {
    extensions.memory = {
      enable = true;
      consolidationModel = "openai-codex/override";
      settings.nested.custom = true;
      settings.consolidationModel = "openai-codex/raw-override";
    };
  };
  memoryDefaultJSON = builtins.fromJSON (
    memoryDefaults.home.file.".pi/agent/defaults/memory.json".text
  );
  memoryOverrideJSON = builtins.fromJSON (
    memoryOverride.home.file.".pi/agent/defaults/memory.json".text
  );
  precedence = evaluate {
    extensions.idle-context-warning = {
      enable = true;
      idleMinutes = 40;
      settings.idleMinutes = 12;
    };
    extensions.subagent = {
      enable = true;
      defaultModel = "named-model";
      settings.defaultModel = "raw-model";
    };
  };
  idle = builtins.fromJSON precedence.home.file.".pi/agent/defaults/idle-context-warning.json".text;
  subagent = builtins.fromJSON precedence.home.file.".pi/agent/defaults/subagent.json".text;
  sandbox = evaluate { extensions.sandbox.enable = true; };
  sandboxSettings = builtins.fromJSON sandbox.home.file.".pi/agent/defaults/sandbox.json".text;
  tiers = evaluate { modelTiers.claude-bridge.cheap = "claude-sonnet-5-5"; };
  withPackages = evaluate {
    settings.packages = [ "npm:fixture" ];
    packages = [
      "npm:fixture"
      "npm:second-fixture"
    ];
  };
  packagesJSON = builtins.fromJSON withPackages.home.file.".pi/agent/settings.json".text;
  badSubagent = [
    { defaultProvider = "openai"; }
    { defaultModel = ""; }
    { defaultModel = "contains whitespace"; }
    { defaultModel = false; }
    { defaultThinkingLevel = "ultra"; }
    { allowedTools = [ "bash" ]; }
  ];
  badFastMode = [
    { enabled = "yes"; }
    { targets = [ "fixture" ]; }
  ];
  goalDefaults = evaluate { extensions.workflows.enable = true; };
  goalLimits = evaluate {
    extensions.workflows = {
      enable = true;
      goal.continuationLimits = {
        automaticTurns = 12;
        noProgressTurns = 4;
      };
      settings.goal.continuationLimits.noProgressTurns = 6;
    };
  };
  goalJSON =
    config:
    (builtins.fromJSON config.home.file.".pi/agent/defaults/workflows.json".text)
    .goal.continuationLimits;
  registry = import ./extension-registry.nix { inherit self; };
  removedPager = evaluate { extensions.pager.enable = true; };
  allLocal = evaluate {
    extensions =
      lib.genAttrs (map (name: registry.extensions.${name}.optionName) registry.localExtensionNames)
        (_: {
          enable = true;
        });
  };
in
assert
  goalJSON goalDefaults == {
    automaticTurns = null;
    noProgressTurns = null;
  };
assert
  goalJSON goalLimits == {
    automaticTurns = 12;
    noProgressTurns = 6;
  };
# Removed feature selections fail explicitly rather than installing missing sources.
assert !(registry.extensions ? pager);
assert !(builtins.tryEval (builtins.deepSeq (registry.resolveExtensions [ "pager" ]) true)).success;
assert !(valid removedPager);
assert lib.any (
  entry: !entry.assertion && lib.hasInfix "pager extension was removed" entry.message
) removedPager.assertions;
assert valid allLocal;
assert !(allLocal.home.file ? ".pi/agent/extensions/pager");
assert lib.all (
  name: builtins.pathExists registry.extensions.${name}.source
) registry.localExtensionNames;
assert
  valid absent
  && valid optedIn
  && valid precedence
  && valid sandbox
  && valid withPackages
  && valid memoryDefaults
  && valid memoryOverride;
# Null is unmanaged, including absence of defaults artifacts; {} opts in.
assert lib.all (
  name:
  !(absent.home.file ? ${".pi/agent/${name}.json"})
  && !(absent.home.file ? ${".pi/agent/defaults/${name}.json"})
  && builtins.fromJSON optedIn.home.file.${".pi/agent/${name}.json"}.text == { }
  && builtins.fromJSON optedIn.home.file.${".pi/agent/defaults/${name}.json"}.text == { }
) names;
assert
  packagesJSON.packages == [
    "npm:fixture"
    "npm:second-fixture"
  ];
assert idle.idleMinutes == 12 && idle.contextPercent == 20;
assert !(idle ? guardedModels);
assert
  subagent == {
    defaultModel = "raw-model";
    defaultThinkingLevel = "low";
  };
assert idle.cheapCompactionModel == "cheap";
assert memoryDefaults.home.file ? ".pi/agent/extensions/memory";
assert memoryDefaults.home.file ? ".pi/agent/extensions/shared";
assert memoryDefaultJSON == { consolidationModel = "openai-codex/gpt-6-luna"; };
assert
  memoryOverrideJSON == {
    consolidationModel = "openai-codex/raw-override";
    nested.custom = true;
  };
assert sandboxSettings.classifierModel == "cheap";
assert !(precedence.home.file ? ".pi/agent/defaults/model-tiers.json");
assert
  builtins.fromJSON tiers.home.file.".pi/agent/defaults/model-tiers.json".text == {
    claude-bridge.cheap = "claude-sonnet-5-5";
  };
assert lib.all (name: sandbox.home.file ? ${".pi/agent/extensions/${name}"}) [
  "sandbox"
  "subagent"
  "subagent-finalizer"
  "shared"
];
assert lib.all (name: builtins.elem name (map lib.getName sandbox.home.packages)) [
  "nodejs"
  "tmux"
];
# Evaluate every assertion boolean, not just the lazy module configuration.
assert lib.all (
  settings:
  !(valid (evaluate {
    extensions.subagent.settings = settings;
  }))
) badSubagent;
assert lib.all (
  settings:
  !(valid (evaluate {
    extensions.openai-fast-mode.settings = settings;
  }))
) badFastMode;
assert valid (evaluate {
  extensions.openai-fast-mode.settings.enabled = false;
});
true
