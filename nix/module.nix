{
  self,
  pi-mcp-adapter ? null,
  pi-openai-fast-mode ? null,
}:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.programs.pi;
  registry = import ./extension-registry.nix { inherit self pi-mcp-adapter pi-openai-fast-mode; };
  json = pkgs.formats.json { };
  jsonObject = lib.types.attrsOf json.type;
  extensionNames = builtins.attrNames registry.extensions;
  selectedExtensions = registry.resolveExtensions (
    builtins.filter (
      name: cfg.extensions.${registry.extensions.${name}.optionName}.enable
    ) extensionNames
  );
  selectedSkills = builtins.filter (name: cfg.skills.${name}.enable) registry.localSkillNames;
  needsBackgroundJobTools =
    cfg.extensions.background-job.enable || lib.elem "subagent" selectedExtensions;
  bundle =
    (import ./mk-extension-bundle.nix {
      inherit
        self
        pi-mcp-adapter
        pi-openai-fast-mode
        lib
        ;
    })
      {
        inherit pkgs;
        extensions = selectedExtensions;
        skills = selectedSkills;
      };
  maintenance = cfg.hostMaintenance;
  maintenanceBundle =
    (import ./mk-extension-bundle.nix {
      inherit self lib;
    })
      {
        inherit pkgs;
        name = "pi-host-maintenance";
        entries = [
          "shared/standalone.mjs"
          "shared/host-maintenance.ts"
        ];
      };
  needsSharedRuntime = lib.any (
    name: builtins.elem name registry.sharedRuntimeExtensionNames
  ) selectedExtensions;
  modelDefaults = {
    inherit (cfg.extensions.subagent) defaultModel defaultThinkingLevel;
  };
  inherit (cfg.extensions.sandbox)
    classifierPrompt
    classifierEnvironment
    classifierBlockCategories
    classifierAllowExceptions
    ;
  classifierFile = name: text: "${pkgs.writeText "classifier-${name}.md" text}";
  namedSettings = {
    # The legacy typed model selects only the separate Paseo conversation.
    # Terminal BTW retains its main-model default unless explicitly configured.
    btw = {
      paseo = { inherit (cfg.extensions.btw) model; };
      terminal = { };
    };
    stamp = { inherit (cfg.extensions.stamp) visibleByDefault; };
    cache-hit-monitor = { inherit (cfg.extensions.cache-hit-monitor) visibleByDefault; };
    idle-context-warning = {
      inherit (cfg.extensions.idle-context-warning)
        idleMinutes
        contextPercent
        cheapCompactionModel
        ;
    };
    memory = {
      inherit (cfg.extensions.memory) autoLearn consolidationModel;
    };
    slow-mode = { inherit (cfg.extensions.slow-mode) enabledByDefault; };
    sandbox = {
      inherit (cfg.extensions.sandbox) classifierModel;
    }
    // lib.optionalAttrs (classifierPrompt != null) {
      classifierPromptFile = "${pkgs.writeText "classifier-prompt.md" classifierPrompt}";
    }
    // lib.optionalAttrs (classifierEnvironment != null) {
      classifierEnvironmentFile = classifierFile "environment" classifierEnvironment;
    }
    // lib.optionalAttrs (classifierBlockCategories != null) {
      classifierBlockCategoriesFile = classifierFile "block-categories" classifierBlockCategories;
    }
    // lib.optionalAttrs (classifierAllowExceptions != null) {
      classifierAllowExceptionsFile = classifierFile "allow-exceptions" classifierAllowExceptions;
    };
    subagent = modelDefaults;
    workflows = {
      goal = {
        continuationLimits = cfg.extensions.workflows.goal.continuationLimits;
        experimental = {
          inherit (cfg.extensions.workflows.goal.experimental) piAutoCoordinator;
        };
      };
      goals = {
        inherit (cfg.extensions.workflows.goals) taskData;
        taskBinary = "${pkgs.taskwarrior3}/bin/task";
        flockBinary = "${pkgs.util-linux}/bin/flock";
        nodeBinary = "${pkgs.nodejs_24}/bin/node";
      };
    };
    session-search = {
      inherit (cfg.extensions.session-search) primer embedding;
      nodeBinary = "${pkgs.nodejs}/bin/node";
    };
    knowledge-search = {
      inherit (cfg.extensions.knowledge-search)
        directories
        extensions
        exclude
        dimensions
        overview
        embedding
        ;
    };
  };
  extensionSettings =
    name:
    lib.recursiveUpdate (namedSettings.${name} or { })
      cfg.extensions.${registry.extensions.${name}.optionName}.settings;
  normalizePackage =
    value:
    if lib.isDerivation value then
      toString value
    else if builtins.isAttrs value then
      value // { source = toString value.source; }
    else
      value;
  nativeSettingsBase = if cfg.settings == null then { } else cfg.settings;
  nativePackages = (nativeSettingsBase.packages or [ ]) ++ cfg.packages;
  nativeSettings =
    if cfg.settings == null && cfg.packages == [ ] then
      null
    else
      nativeSettingsBase
      // lib.optionalAttrs (cfg.packages != [ ] || nativeSettingsBase ? packages) {
        packages = lib.unique (map normalizePackage nativePackages);
      };
  nativeDocuments = lib.filterAttrs (_: value: value != null) {
    settings = nativeSettings;
    models = cfg.models;
    keybindings = cfg.keybindings;
    mcp = cfg.mcp;
  };
  nativeDefaults = json.generate "pi-native-defaults.json" nativeDocuments;
  extensionFiles = lib.listToAttrs (
    map (
      name:
      let
        entry = registry.extensions.${name};
        source =
          "${bundle}/${entry.manifestPath}"
          + lib.optionalString (entry ? installSubdir) "/${entry.installSubdir}";
        indexFile = "${source}/index.ts";
        indexSource = "export { default } from \"${indexFile}\"; export * from \"${indexFile}\";";
        # Jiti can retain relative-import resolutions across a switch of the
        # stable Home Manager symlinks. Enter local extensions through their
        # immutable bundle path so /reload gets the entire new module graph.
        autoloadSource = pkgs.runCommand "pi-${name}-autoload" { } ''
          cp -rs ${lib.escapeShellArg source} "$out"
          chmod u+w "$out"
          rm "$out/index.ts"
          printf '%s\n' ${lib.escapeShellArg indexSource} > "$out/index.ts"
        '';
      in
      {
        name = "${cfg.agentDir}/extensions/${entry.installName}";
        value = {
          source = if lib.elem name registry.localExtensionNames then autoloadSource else source;
          # Link source files, never the containing directory: upstream Fast Mode
          # persists config.json alongside its sources.
          recursive = true;
        };
      }
    ) selectedExtensions
  );
  defaultsFiles = lib.listToAttrs (
    map (name: {
      name = "${cfg.agentDir}/defaults/${name}.json";
      value.text = builtins.toJSON (extensionSettings name);
    }) selectedExtensions
  );
  skillFiles = lib.listToAttrs (
    map (name: {
      name = "${cfg.agentDir}/skills/${name}";
      value = {
        source = "${bundle}/${registry.skills.${name}.manifestPath}";
        recursive = true;
      };
    }) selectedSkills
  );
  subagentSettings = extensionSettings "subagent";
  subagentKeys = [
    "defaultModel"
    "defaultThinkingLevel"
  ];
  subagentSettingsValid =
    lib.all (key: lib.elem key subagentKeys) (builtins.attrNames cfg.extensions.subagent.settings)
    && lib.all (
      key:
      builtins.isString subagentSettings.${key}
      && builtins.match "[^[:space:]]+" subagentSettings.${key} != null
    ) subagentKeys
    && builtins.elem subagentSettings.defaultThinkingLevel thinkingLevels;
  fastModeSettings = cfg.extensions.openai-fast-mode.settings;
  fastModeSettingsValid =
    lib.all (key: key == "enabled") (builtins.attrNames fastModeSettings)
    && (!(fastModeSettings ? enabled) || builtins.isBool fastModeSettings.enabled);
  thinkingLevels = [
    "off"
    "minimal"
    "low"
    "medium"
    "high"
    "xhigh"
    "max"
  ];
  thinkingType = lib.types.enum thinkingLevels;
  stringOption =
    default: description:
    lib.mkOption {
      type = lib.types.str;
      inherit default description;
    };
  boolOption =
    default: description:
    lib.mkOption {
      type = lib.types.bool;
      inherit default description;
    };
in
{
  imports = [
    (lib.mkRemovedOptionModule [ "programs" "pi" "extensions" "pager" ] (
      "The pager extension was removed. Remove this configuration; "
      + "use native Pi scrolling, fullscreen, Ctrl+O or the external editor instead."
    ))
  ];

  options.programs.pi = {
    enable = lib.mkEnableOption "pi coding agent";
    package = lib.mkOption {
      type = lib.types.nullOr lib.types.package;
      default = null;
      description = "Pi executable to install; null leaves home.packages unchanged.";
    };
    agentDir = lib.mkOption {
      type = lib.types.strMatching "[^/].*";
      default = ".pi/agent";
      description =
        "Agent directory relative to home. Sets PI_CODING_AGENT_DIR; "
        + "must not contain parent traversal.";
    };
    modelTiers = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = lib.genAttrs [ "cheap" "expensive" "superintelligence" ] (
            tier:
            lib.mkOption {
              type = lib.types.nullOr (lib.types.strMatching "[^[:space:]/:][^[:space:]]*");
              default = null;
              description = lib.concatStrings [
                "Model ID for the ${tier} tier on this provider. "
                "Null keeps the built-in."
              ];
            }
          );
        }
      );
      default = { };
      example = lib.literalExpression ''{ claude-bridge.cheap = "claude-sonnet-5-5"; }'';
      description =
        "Per-provider model tiers, merged over the built-in openai-codex and "
        + "claude-bridge tables. A tier name (cheap, expensive, superintelligence) "
        + "used as a model resolves to that tier's model on the session's provider.";
    };
    hostMaintenance = {
      enable = lib.mkEnableOption (
        "the one host-wide maintenance timer for retained native worker groups and background jobs"
      );
      sdk = lib.mkOption {
        type = lib.types.str;
        example = lib.literalExpression ''"''${pi-coding-agent}/lib/node_modules/pi-monorepo"'';
        description =
          "Installed Node package directory of @earendil-works/pi-coding-agent. "
          + "The maintainer imports this SDK. The compiled Pi binary does not provide one.";
      };
      interval = lib.mkOption {
        type = lib.types.str;
        default = "15min";
        description = "Time between the end of one maintenance pass and the start of the next.";
      };
      environment = lib.mkOption {
        type = lib.types.attrsOf lib.types.str;
        default = { };
        example = {
          PI_TUI_WORKER_STATE_ROOT = "/var/lib/pi-tui";
        };
        description =
          "Extra environment for the pass. Set the same worker state root that Pi uses "
          + "when it is not the default.";
      };
    };
    quietState.enable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description =
        "Enable quiet harness background-state delivery. "
        + "PAE_QUIET_STATE_DISABLED remains a higher-priority runtime kill switch.";
    };
    nativeConfigMode = lib.mkOption {
      type = lib.types.enum [
        "managed"
        "mutable"
      ];
      default = "managed";
      description =
        "managed links native settings/models read-only (UI changes cannot persist); "
        + "mutable only seeds missing files once on activation, "
        + "with no reconciliation of existing files. "
        + "Symlinks are never migrated automatically.";
    };
    settings = lib.mkOption {
      type = lib.types.nullOr jsonObject;
      default = null;
      description =
        "Native Pi settings; null leaves existing configuration unmanaged "
        + "unless packages are added. In managed mode these are read-only; "
        + "mutable mode only seeds a missing settings.json, "
        + "never updating an existing file. No secrets.";
    };
    models = lib.mkOption {
      type = lib.types.nullOr jsonObject;
      default = null;
      description =
        "Native models.json configuration; null leaves it unmanaged. "
        + "Otherwise read-only in managed mode or used to seed a missing writable file "
        + "once in mutable mode. "
        + "Use environment references, never literal credentials.";
    };
    keybindings = lib.mkOption {
      type = lib.types.nullOr jsonObject;
      default = null;
      description =
        "Native keybindings.json object; null leaves it unmanaged. "
        + "Otherwise read-only in managed mode or used to seed a missing writable file "
        + "once in mutable mode.";
    };
    mcp = lib.mkOption {
      type = lib.types.nullOr jsonObject;
      default = null;
      description =
        "Native mcp.json object; null leaves it unmanaged. "
        + "Otherwise read-only in managed mode or used to seed a missing writable file "
        + "once in mutable mode. "
        + "Never include literal credentials; use supported environment references.";
    };
    extraSkills = lib.mkOption {
      type = lib.types.attrsOf lib.types.path;
      default = { };
      description =
        "Additional skill source directories keyed by safe skill name, "
        + "recursively linked under agentDir/skills. "
        + "Names must not collide with enabled registry skills.";
    };
    packages = lib.mkOption {
      type = lib.types.listOf (
        lib.types.oneOf [
          lib.types.str
          lib.types.package
          (lib.types.submodule {
            freeformType = jsonObject;
            options.source = lib.mkOption {
              type = lib.types.either lib.types.str lib.types.package;
            };
          })
        ]
      );
      default = [ ];
      description =
        "Additive native Pi package declarations: source strings, Nix package derivations, "
        + "or source/filter objects. Store paths become strings, not serialized derivations.";
    };
    contextFiles = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = {
            source = lib.mkOption {
              type = lib.types.nullOr lib.types.path;
              default = null;
              description = "Source file; mutually exclusive with text.";
            };
            text = lib.mkOption {
              type = lib.types.nullOr lib.types.lines;
              default = null;
              description = "Literal context text; mutually exclusive with source.";
            };
          };
        }
      );
      default = { };
      description =
        "Read-only Markdown context files keyed by filename relative to agentDir, "
        + "e.g. AGENTS.md and APPEND_SYSTEM.md. No secrets. "
        + "Reserved defaults/extensions/skills paths are not allowed.";
    };
    extensions =
      lib.recursiveUpdate
        (lib.listToAttrs (
          map (name: {
            name = registry.extensions.${name}.optionName;
            value = {
              enable =
                if name == "issue" then
                  lib.mkOption {
                    type = lib.types.bool;
                    default = true;
                    description = "Whether to enable the ${name} extension.";
                  }
                else
                  lib.mkEnableOption "${name} extension";
              settings = lib.mkOption {
                type = jsonObject;
                default = { };
                description =
                  "Direct JSON configuration defaults for ${name}. "
                  + "Recursively overrides named options; user preferences and runtime overrides "
                  + "take precedence. Never put secrets, capabilities, "
                  + "or runtime identities here. "
                  + "Subagent accepts only its three model defaults.";
              };
            };
          }) extensionNames
        ))
        {
          workflows.goal = {
            experimental.piAutoCoordinator = boolOption false (
              "Select the experimental pi-auto executor for saved coordinator Goals. "
              + "The native executor remains the default."
            );
            continuationLimits = lib.genAttrs [ "automaticTurns" "noProgressTurns" ] (
              name:
              lib.mkOption {
                type = lib.types.nullOr lib.types.ints.positive;
                default = null;
                description =
                  "Default ${name} limit for Goals; null is unlimited. "
                  + "Per-goal overrides and mutable user settings take precedence.";
              }
            );
          };
          workflows.goals = {
            taskData = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description =
                "Dedicated local Taskwarrior database. "
                + "Null uses /var/tmp/pi-goals-UID/taskwarrior. NFS is refused.";
            };
          };
          session-search = {
            primer.enabled = boolOption false (
              "Inject recent-session context at startup; disabled by default."
            );
            embedding = lib.mkOption {
              type = lib.types.nullOr (lib.types.attrsOf json.type);
              default = null;
              description = lib.concatStrings [
                "Optional semantic embedding provider settings. "
                "Null keeps keyword-only search."
              ];
            };
          };
          knowledge-search = {
            directories = lib.mkOption {
              type = lib.types.listOf lib.types.str;
              default = [ ];
              description = "Directories containing searchable knowledge files.";
            };
            extensions = lib.mkOption {
              type = lib.types.listOf lib.types.str;
              default = [
                ".md"
                ".txt"
              ];
              description = "File extensions indexed by knowledge-search.";
            };
            exclude = lib.mkOption {
              type = lib.types.listOf lib.types.str;
              default = [
                "node_modules"
                ".git"
                ".obsidian"
                ".trash"
              ];
              description = "Directory names excluded from knowledge indexing.";
            };
            dimensions = lib.mkOption {
              type = lib.types.ints.positive;
              default = 1536;
              description = "Embedding vector dimensions.";
            };
            overview = lib.mkOption {
              type = lib.types.submodule {
                options = {
                  inject = boolOption true "Inject a knowledge directory overview into context.";
                  maxDepth = lib.mkOption {
                    type = lib.types.ints.between 0 10;
                    default = 2;
                    description = "Maximum folder depth in the injected overview.";
                  };
                  maxFoldersPerDir = lib.mkOption {
                    type = lib.types.ints.between 1 100;
                    default = 20;
                    description = "Maximum folders shown per directory.";
                  };
                  maxKeywordsPerFolder = lib.mkOption {
                    type = lib.types.ints.between 0 20;
                    default = 5;
                    description = "Maximum keywords shown per overview folder.";
                  };
                };
              };
              default = { };
              description = "Bounds and injection behavior for the knowledge overview.";
            };
            embedding = lib.mkOption {
              type = lib.types.nullOr (
                lib.types.submodule {
                  options = {
                    type = lib.mkOption {
                      type = lib.types.enum [
                        "openai"
                        "openai-compatible"
                        "ollama"
                      ];
                      description = "Embedding provider implementation.";
                    };
                    model = lib.mkOption {
                      type = lib.types.str;
                      default = "text-embedding-3-small";
                      description = "Embedding model identifier.";
                    };
                    baseUrl = lib.mkOption {
                      type = lib.types.nullOr lib.types.str;
                      default = null;
                      description = "Optional embedding provider base URL.";
                    };
                    url = lib.mkOption {
                      type = lib.types.nullOr lib.types.str;
                      default = null;
                      description = "Optional Ollama endpoint URL.";
                    };
                    apiKeyEnv = lib.mkOption {
                      type = lib.types.str;
                      default = "OPENAI_API_KEY";
                      description = "Environment variable containing the provider API key.";
                    };
                  };
                }
              );
              default = null;
              description = "Optional embedding provider; null disables semantic embeddings.";
            };
          };
          btw.model = stringOption "cheap" (
            "Model for Paseo side conversations: a tier (cheap, expensive, superintelligence) "
            + "or a model ID, always on the session's provider. "
            + "Unavailable models fail without fallback."
          );
          stamp.visibleByDefault = boolOption false (
            lib.concatStrings [
              "Show native transcript stamps "
              "at session start."
            ]
          );
          cache-hit-monitor.visibleByDefault = boolOption false (
            lib.concatStrings [
              "Show the native cache widget "
              "at session start."
            ]
          );
          slow-mode.enabledByDefault = boolOption false "Start each session with slow-mode active.";
          sandbox.classifierModel = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = "cheap";
            description = ''
              Model[:thinking] that judges AgentSH approvals.
              A tier (cheap, expensive, superintelligence) or model ID uses the
              conversation's provider.
              An explicit provider/model is kept. Null uses the session model.
            '';
          };
          sandbox.classifierPrompt = lib.mkOption {
            type = lib.types.nullOr lib.types.lines;
            default = null;
            description = ''
              Full replacement prompt for the AgentSH approval classifier.
              Replaces the fixed template and all policy slots; the tool instruction is appended.
              Null uses the shipped template composed with configured policy slots.
            '';
          };
          sandbox.classifierEnvironment = lib.mkOption {
            type = lib.types.nullOr lib.types.lines;
            default = null;
            description = "Replacement environment/trust-boundary slot for the classifier prompt.";
          };
          sandbox.classifierBlockCategories = lib.mkOption {
            type = lib.types.nullOr lib.types.lines;
            default = null;
            description = "Replacement block-category slot for the classifier prompt.";
          };
          sandbox.classifierAllowExceptions = lib.mkOption {
            type = lib.types.nullOr lib.types.lines;
            default = null;
            description = "Replacement allow-exception slot for the classifier prompt.";
          };
          memory = {
            autoLearn = boolOption true (
              "Learn from confirmed human turns after the agent settles and becomes idle."
            );
            consolidationModel = stringOption "cheap" (
              "Memory consolidation model: a tier on the session's provider, or provider/model."
            );
          };
          idle-context-warning = {
            idleMinutes = lib.mkOption {
              type = lib.types.ints.between 1 1440;
              default = 30;
              description = "Idle duration in minutes before the warning/recovery threshold.";
            };
            contextPercent = lib.mkOption {
              type = lib.types.ints.between 1 100;
              default = 20;
              description = "Minimum used context percentage for an idle warning.";
            };
            cheapCompactionModel = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = "cheap";
              description =
                "Model[:thinking] for idle recovery: "
                + "a tier (cheap, expensive, superintelligence) "
                + "or a model ID, on the session's provider. "
                + "Null uses normal Pi compaction; no provider fallback.";
            };
          };
          subagent = {
            defaultModel = stringOption "cheap" (
              "Default model for new subagents: a tier (cheap, expensive, superintelligence) "
              + "or a model ID on the session's provider, "
              + "or an explicit provider/model."
            );
            defaultThinkingLevel = lib.mkOption {
              type = thinkingType;
              default = "low";
              description = lib.concatStrings [
                "Subagent thinking unless the explicit task model "
                "includes a thinking suffix."
              ];
            };
          };
        };
    skills = lib.genAttrs registry.localSkillNames (name: {
      enable = lib.mkEnableOption "${name} skill";
    });
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = !(builtins.elem ".." (lib.splitString "/" cfg.agentDir));
        message = "programs.pi.agentDir must be relative to home without parent traversal.";
      }
      {
        assertion = subagentSettingsValid;
        message =
          "programs.pi.extensions.subagent.settings accepts only "
          + "defaultModel/defaultThinkingLevel; "
          + "effective model defaults must be nonempty strings without whitespace "
          + "and thinking must be off|minimal|low|medium|high|xhigh|max. "
          + "Launcher policy cannot be overridden.";
      }
      {
        assertion = fastModeSettingsValid;
        message =
          "programs.pi.extensions.openai-fast-mode.settings supports only enabled, "
          + "which must be a boolean; supported targets remain package-owned.";
      }
      {
        assertion = lib.all (
          name:
          let
            validName = builtins.match "[A-Za-z0-9][A-Za-z0-9._-]*" name != null;
          in
          validName && !lib.elem name selectedSkills
        ) (builtins.attrNames cfg.extraSkills);
        message =
          "programs.pi.extraSkills requires safe skill names without collisions "
          + "with enabled registry skills.";
      }
      {
        assertion = lib.all (
          name:
          lib.hasSuffix ".md" name
          && !(lib.hasPrefix "/" name)
          && !(builtins.elem ".." (lib.splitString "/" name))
          && !(builtins.elem (builtins.head (lib.splitString "/" name)) [
            "defaults"
            "extensions"
            "skills"
          ])
          && (
            let
              file = cfg.contextFiles.${name};
            in
            (file.source == null) != (file.text == null)
          )
        ) (builtins.attrNames cfg.contextFiles);
        message = lib.concatStrings [
          "programs.pi.contextFiles requires safe relative names "
          "and exactly one of source or text."
        ];
      }
    ];
    programs.pi.package = lib.mkDefault self.packages.${pkgs.stdenv.hostPlatform.system}.pi;
    home.sessionVariables.PI_CODING_AGENT_DIR = "${config.home.homeDirectory}/${cfg.agentDir}";
    home.packages =
      lib.optional (cfg.package != null) cfg.package
      ++ lib.optionals needsBackgroundJobTools [
        pkgs.nodejs
        pkgs.tmux
        (if pkgs.stdenv.hostPlatform.isDarwin then pkgs.flock else pkgs.util-linux)
      ]
      ++ lib.optional cfg.extensions.session-search.enable pkgs.nodejs
      ++ lib.optionals cfg.extensions.pdf.enable [
        pkgs.poppler-utils
        pkgs.imagemagick
      ];
    home.file =
      extensionFiles
      // defaultsFiles
      // skillFiles
      // lib.optionalAttrs (cfg.nativeConfigMode == "managed") (
        lib.mapAttrs' (
          name: value:
          lib.nameValuePair "${cfg.agentDir}/${name}.json" {
            text = builtins.toJSON value;
          }
        ) nativeDocuments
      )
      // lib.optionalAttrs needsSharedRuntime {
        "${cfg.agentDir}/extensions/shared" = {
          source = "${bundle}/shared";
          recursive = true;
        };
      }
      // lib.mapAttrs' (
        name: source:
        lib.nameValuePair "${cfg.agentDir}/skills/${name}" {
          inherit source;
          recursive = true;
        }
      ) cfg.extraSkills
      // lib.mapAttrs' (
        name: file:
        lib.nameValuePair "${cfg.agentDir}/${name}" (lib.filterAttrs (_: value: value != null) file)
      ) cfg.contextFiles
      // {
        "${cfg.agentDir}/defaults/quiet-state.json".text = builtins.toJSON {
          enabled = cfg.quietState.enable;
        };
      }
      // lib.optionalAttrs (cfg.modelTiers != { }) {
        "${cfg.agentDir}/defaults/model-tiers.json".text = builtins.toJSON (
          lib.mapAttrs (_: lib.filterAttrs (_: model: model != null)) cfg.modelTiers
        );
      }
      // lib.mapAttrs' (
        name: value:
        lib.nameValuePair "${cfg.agentDir}/defaults/${name}.json" {
          text = builtins.toJSON value;
        }
      ) nativeDocuments;
    systemd.user.services.pi-host-maintenance = lib.mkIf maintenance.enable {
      Unit.Description = "Pi native worker group and background job maintenance";
      Service = {
        Type = "oneshot";
        Environment = lib.mapAttrsToList (name: value: "${name}=${value}") (
          {
            PI_CODING_AGENT_DIR = "${config.home.homeDirectory}/${cfg.agentDir}";
            PATH = lib.makeBinPath [
              pkgs.nodejs_24
              pkgs.tmux
              pkgs.util-linux
              pkgs.systemd
            ];
          }
          // maintenance.environment
        );
        ExecStart = lib.escapeShellArgs [
          "${pkgs.nodejs_24}/bin/node"
          "--experimental-transform-types"
          "${maintenanceBundle}/shared/standalone.mjs"
          maintenance.sdk
          "${maintenanceBundle}/shared/host-maintenance.ts"
        ];
      };
    };
    systemd.user.timers.pi-host-maintenance = lib.mkIf maintenance.enable {
      Unit.Description = "Periodic Pi host maintenance";
      Timer = {
        OnStartupSec = maintenance.interval;
        OnUnitInactiveSec = maintenance.interval;
      };
      Install.WantedBy = [ "timers.target" ];
    };
    # HM's per-file collision check cannot recognize an old whole-directory
    # ancestor link. Archive only links proven by the old generation/history;
    # unknown/custom paths are left to the ordinary collision check (no force).
    home.activation.piMigrateExtensionLinks = lib.hm.dag.entryBefore [ "checkLinkTargets" ] ''
      piMigrationDryRun=()
      if [[ -v DRY_RUN || -n "''${DRY_RUN_CMD:-}" ]]; then
        piMigrationDryRun=(--dry-run)
      fi
      ${pkgs.python3}/bin/python3 ${./migrate-extension-links.py} \
        --home ${lib.escapeShellArg config.home.homeDirectory} \
        --old-generation "''${oldGenPath:-}" \
        --profile "''${genProfilePath:-}" \
        "''${piMigrationDryRun[@]}" \
        ${
          lib.escapeShellArgs (
            lib.filter
              (
                path:
                let
                  file = config.home.file.${path};
                in
                (file.enable or true) && file.recursive && (file.target or path) == path
              )
              (
                builtins.attrNames extensionFiles
                ++ lib.optional needsSharedRuntime "${cfg.agentDir}/extensions/shared"
              )
          )
        } || exit 1
    '';
    # Native Pi does not support an additional defaults file. Seed absent native
    # files only; never read/merge/overwrite preferences or race native saves.
    # Existing files, credentials, user state, and symlinks are left untouched.
    home.activation.piNativeDefaults = lib.mkIf (cfg.nativeConfigMode == "mutable") (
      lib.hm.dag.entryAfter [ "writeBoundary" "linkGeneration" ] ''
        run ${pkgs.python3}/bin/python3 ${./merge-native-defaults.py} \
          ${lib.escapeShellArg "${config.home.homeDirectory}/${cfg.agentDir}"} ${nativeDefaults}
      ''
    );
  };
}
