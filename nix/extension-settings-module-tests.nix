# Unit-level module outputs, not a substitute for real Home Manager integration.
{ self, pkgs }:
let
  inherit (pkgs) lib;
  inherit (import ./module-test-harness.nix { inherit self pkgs; }) evaluate valid;
  absent = evaluate { };
  issueDefault = evaluate { };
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
  memoryNamedFalse = evaluate {
    extensions.memory = {
      enable = true;
      autoLearn = false;
    };
  };
  memoryOverride = evaluate {
    extensions.memory = {
      enable = true;
      autoLearn = true;
      consolidationModel = "openai-codex/override";
      settings.autoLearn = false;
      settings.nested.custom = true;
      settings.consolidationModel = "openai-codex/raw-override";
    };
  };
  memoryDefaultJSON = builtins.fromJSON (
    memoryDefaults.home.file.".pi/agent/defaults/memory.json".text
  );
  memoryNamedFalseJSON = builtins.fromJSON (
    memoryNamedFalse.home.file.".pi/agent/defaults/memory.json".text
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
  sandboxPrompt = evaluate {
    extensions.sandbox = {
      enable = true;
      classifierPrompt = "Ask about everything.";
    };
  };
  sandboxPromptJSON = sandboxPrompt.home.file.".pi/agent/defaults/sandbox.json".text;
  # The settings refer to the written prompt, so drop the store context before parsing.
  sandboxPromptSettings = builtins.fromJSON (builtins.unsafeDiscardStringContext sandboxPromptJSON);
  sandboxPromptFile = sandboxPromptSettings.classifierPromptFile;
  policySlots = {
    classifierEnvironment = "fixture environment";
    classifierBlockCategories = "fixture categories";
    classifierAllowExceptions = "fixture exceptions";
  };
  sandboxPolicy = evaluate {
    extensions.sandbox = policySlots // {
      enable = true;
    };
  };
  sandboxPolicyJSON = sandboxPolicy.home.file.".pi/agent/defaults/sandbox.json".text;
  sandboxPolicySettings = builtins.fromJSON (builtins.unsafeDiscardStringContext sandboxPolicyJSON);
  sandboxPolicyOverride = evaluate {
    extensions.sandbox = policySlots // {
      enable = true;
      classifierPrompt = "fixture replacement";
      settings.classifierEnvironmentFile = "/fixture/custom-environment.md";
    };
  };
  sandboxPolicyOverrideSettings = builtins.fromJSON (
    builtins.unsafeDiscardStringContext (
      sandboxPolicyOverride.home.file.".pi/agent/defaults/sandbox.json".text
    )
  );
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
  knowledgeSearch = evaluate {
    extensions.knowledge-search = {
      enable = true;
      directories = [ "/srv/notes" ];
      extensions = [ ".md" ];
      exclude = [ ".git" ];
      dimensions = 768;
      overview = {
        inject = false;
        maxDepth = 3;
        maxFoldersPerDir = 12;
        maxKeywordsPerFolder = 8;
      };
      embedding = {
        type = "ollama";
        model = "nomic-embed-text";
        url = "http://127.0.0.1:11434";
      };
    };
  };
  knowledgeSearchSettings =
    builtins.fromJSON
      knowledgeSearch.home.file.".pi/agent/defaults/knowledge-search.json".text;
  knowledgeSearchDefaults = evaluate { extensions.knowledge-search.enable = true; };
  sessionSearchDefaults = evaluate { extensions.session-search.enable = true; };
  sessionSearchSettings = builtins.fromJSON (
    builtins.unsafeDiscardStringContext (
      sessionSearchDefaults.home.file.".pi/agent/defaults/session-search.json".text
    )
  );
  knowledgeSearchDefaultSettings =
    builtins.fromJSON
      knowledgeSearchDefaults.home.file.".pi/agent/defaults/knowledge-search.json".text;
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
  # Taskwarrior defaults contain store paths; only discard context in this assertion fixture.
  goalJSON =
    config:
    builtins.fromJSON (
      builtins.unsafeDiscardStringContext config.home.file.".pi/agent/defaults/workflows.json".text
    );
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
assert (goalJSON goalDefaults).goal.experimental.piAutoCoordinator == false;
assert
  (goalJSON goalDefaults).goal.continuationLimits == {
    automaticTurns = null;
    noProgressTurns = null;
  };
assert
  (goalJSON goalLimits).goal.continuationLimits == {
    automaticTurns = 12;
    noProgressTurns = 6;
  };
assert (goalJSON goalLimits).goal.experimental.piAutoCoordinator == false;
assert
  (goalJSON (evaluate {
    extensions.workflows = {
      enable = true;
      goal.experimental.piAutoCoordinator = true;
    };
  })).goal.experimental.piAutoCoordinator;
# Removed feature selections fail explicitly rather than installing missing sources.
assert !(registry.extensions ? pager);
assert !(builtins.tryEval (builtins.deepSeq (registry.resolveExtensions [ "pager" ]) true)).success;
assert !(valid removedPager);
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
  && valid memoryNamedFalse
  && valid memoryOverride
  && valid knowledgeSearch
  && valid knowledgeSearchDefaults;
assert valid sessionSearchDefaults;
assert sessionSearchSettings.primer.enabled == false;
assert sessionSearchSettings.embedding == null;
assert lib.hasSuffix "/bin/node" sessionSearchSettings.nodeBinary;
assert valid (evaluate {
  extensions.session-search = {
    enable = true;
    primer.enabled = true;
    embedding = {
      type = "openai-compatible";
      baseUrl = "https://embeddings.example.test";
      model = "test-model";
    };
  };
});
assert knowledgeSearchDefaultSettings.directories == [ ];
assert
  knowledgeSearchDefaultSettings.extensions == [
    ".md"
    ".txt"
  ];
assert
  knowledgeSearchDefaultSettings.exclude == [
    "node_modules"
    ".git"
    ".obsidian"
    ".trash"
  ];
assert knowledgeSearchDefaultSettings.dimensions == 1536;
assert
  knowledgeSearchDefaultSettings.overview == {
    inject = true;
    maxDepth = 2;
    maxFoldersPerDir = 20;
    maxKeywordsPerFolder = 5;
  };
assert knowledgeSearchDefaultSettings.embedding == null;
assert knowledgeSearchSettings.directories == [ "/srv/notes" ];
assert knowledgeSearchSettings.extensions == [ ".md" ];
assert knowledgeSearchSettings.exclude == [ ".git" ];
assert knowledgeSearchSettings.dimensions == 768;
assert knowledgeSearchSettings.overview.inject == false;
assert knowledgeSearchSettings.overview.maxDepth == 3;
assert knowledgeSearchSettings.overview.maxFoldersPerDir == 12;
assert knowledgeSearchSettings.overview.maxKeywordsPerFolder == 8;
assert knowledgeSearchSettings.embedding.type == "ollama";
assert knowledgeSearchSettings.embedding.model == "nomic-embed-text";
assert knowledgeSearchSettings.embedding.url == "http://127.0.0.1:11434";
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
assert
  memoryDefaultJSON == {
    autoLearn = true;
    consolidationModel = "cheap";
  };
assert
  memoryNamedFalseJSON == {
    autoLearn = false;
    consolidationModel = "cheap";
  };
assert
  memoryOverrideJSON == {
    autoLearn = false;
    consolidationModel = "openai-codex/raw-override";
    nested.custom = true;
  };
assert sandboxSettings.classifierModel == "cheap";
assert !(sandboxSettings ? classifierPromptFile);
assert !(sandboxSettings ? classifierEnvironmentFile);
assert !(sandboxSettings ? classifierBlockCategoriesFile);
assert !(sandboxSettings ? classifierAllowExceptionsFile);
assert valid sandboxPolicy && valid sandboxPolicyOverride;
assert !(sandboxPolicySettings ? classifierPromptFile);
assert
  sandboxPolicySettings.classifierEnvironmentFile == builtins.unsafeDiscardStringContext (
    toString (pkgs.writeText "classifier-environment.md" policySlots.classifierEnvironment)
  );
assert
  sandboxPolicySettings.classifierBlockCategoriesFile == builtins.unsafeDiscardStringContext (
    toString (pkgs.writeText "classifier-block-categories.md" policySlots.classifierBlockCategories)
  );
assert
  sandboxPolicySettings.classifierAllowExceptionsFile == builtins.unsafeDiscardStringContext (
    toString (pkgs.writeText "classifier-allow-exceptions.md" policySlots.classifierAllowExceptions)
  );
assert sandboxPolicyOverrideSettings.classifierEnvironmentFile == "/fixture/custom-environment.md";
assert
  sandboxPolicyOverrideSettings.classifierPromptFile == builtins.unsafeDiscardStringContext (
    toString (pkgs.writeText "classifier-prompt.md" "fixture replacement")
  );
assert lib.hasPrefix builtins.storeDir sandboxPromptFile;
assert lib.hasSuffix "-classifier-prompt.md" sandboxPromptFile;
assert issueDefault.programs.pi.extensions.issue.enable;
assert issueDefault.home.file ? ".pi/agent/extensions/issue";
assert issueDefault.home.file ? ".pi/agent/extensions/questionnaire";
assert !(precedence.home.file ? ".pi/agent/defaults/model-tiers.json");
assert
  builtins.fromJSON tiers.home.file.".pi/agent/defaults/model-tiers.json".text == {
    claude-bridge.cheap = "claude-sonnet-5-5";
  };
assert lib.all (name: sandbox.home.file ? ${".pi/agent/extensions/${name}"}) [
  "sandbox"
  "subagent"
  "subagent-finalizer"
  "background-job"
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
