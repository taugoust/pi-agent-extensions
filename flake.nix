{
  description = "A collection of pi coding agent extensions";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-26.05-darwin";

    # Used only by the activation migration integration check.
    home-manager = {
      url = "github:nix-community/home-manager/release-26.05";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    llm-agents-nix = {
      url = "github:numtide/llm-agents.nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    # Keep terminal tools current without upgrading the separately pinned Pi package.
    llm-agents-terminal-tools = {
      url = "github:numtide/llm-agents.nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    # The Pi that production runs (nix-config pins the same input). The subagent check runs its
    # real TUI tests on it, because the compiled Bun build in packages.pi segfaults (#96).
    nixpkgs-pi.url = "github:NixOS/nixpkgs/master";

    pi-mcp-adapter = {
      url = "github:nicobailon/pi-mcp-adapter";
      flake = false;
    };

    pi-claude-bridge = {
      url = "github:elidickinson/pi-claude-bridge";
      flake = false;
    };

    pi-openai-fast-mode = {
      url = "github:johncmunson/pi-openai-fast-mode/v0.3.0";
      flake = false;
    };

    treefmt-nix = {
      url = "github:numtide/treefmt-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      home-manager,
      llm-agents-nix,
      llm-agents-terminal-tools,
      nixpkgs-pi,
      pi-mcp-adapter,
      pi-claude-bridge,
      pi-openai-fast-mode,
      treefmt-nix,
      ...
    }:
    let
      systems = [
        "aarch64-darwin"
        "x86_64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      tlxSystems = [
        "aarch64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      hasTlx = system: builtins.elem system tlxSystems;
      treefmtFor =
        system:
        let
          systemPkgs = nixpkgs.legacyPackages.${system};
        in
        treefmt-nix.lib.evalModule systemPkgs ./nix/treefmt.nix;
      registry = import ./nix/extension-registry.nix {
        inherit self pi-mcp-adapter pi-openai-fast-mode;
      };
    in
    {
      lib = {
        availableExtensions = builtins.attrNames registry.extensions;
        availableSkills = builtins.attrNames registry.skills;
        mkExtensionBundle = import ./nix/mk-extension-bundle.nix {
          inherit self pi-mcp-adapter pi-openai-fast-mode;
          lib = nixpkgs.lib;
        };
      };

      packages = forAllSystems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
          extensionBundle = self.lib.mkExtensionBundle;
          extensionsPackage = import ./nix/package.nix {
            inherit
              self
              pkgs
              pi-mcp-adapter
              pi-openai-fast-mode
              ;
          };
        in
        {
          default = extensionsPackage;
          extensions = extensionsPackage;
          # Import Pi's upstream derivation directly: the llm-agents-nix flake
          # constructs all packages eagerly, and an unrelated package requires
          # unstable-only installAgentSkills from its separately pinned nixpkgs.
          pi =
            (pkgs.callPackage (llm-agents-nix + "/packages/pi/package.nix") {
              formatelf = import (llm-agents-nix + "/packages/formatelf/package.nix") {
                inherit (pkgs)
                  lib
                  stdenv
                  rustPlatform
                  fetchFromGitHub
                  makeSetupHook
                  ;
              };
              mkUpdater = import (llm-agents-nix + "/lib/mk-updater.nix") { inherit (pkgs) lib; };
              versionCheckHomeHook = pkgs.callPackage (
                llm-agents-nix + "/packages/versionCheckHomeHook/package.nix"
              ) { };
            }).overrideAttrs
              (old: {
                # Native shell-renderer preference, including a live /settings toggle.
                patches = (old.patches or [ ]) ++ [
                  ./nix/pi-tool-timing.patch
                  ./nix/pi-run-cancellation.patch
                ];
                # npm dependencies exist only after configure; patch BOTH SDK Node
                # core and the prebuilt chunk used by the native Bun release.
                preBuild = (old.preBuild or "") + ''
                  node scripts/patch-run-cancellation.mjs
                  node ${./nix/patch-command-feedback.mjs} .
                '';
                # Review deployments intentionally omit test/install-check phases.
                doCheck = false;
                doInstallCheck = false;
              });
          pi-claude-bridge = pkgs.callPackage ./nix/pi-claude-bridge {
            src = pi-claude-bridge;
          };
          pi-openai-fast-mode = pkgs.callPackage ./nix/pi-openai-fast-mode {
            src = pi-openai-fast-mode;
          };
          pi-mcp-adapter-src = pkgs.runCommand "pi-mcp-adapter-src" { } ''
            cp -R ${pi-mcp-adapter} "$out"
            chmod -R u+rwX "$out"
          '';

          apalache = pkgs.callPackage ./nix/apalache.nix { };
          apalache-tla-modules = pkgs.callPackage ./nix/apalache-tla-modules.nix { };
          tlc = pkgs.callPackage ./nix/tlc.nix {
            inherit (self.packages.${system}) apalache-tla-modules;
          };
          quint-language-server = pkgs.callPackage ./nix/quint-language-server.nix { };
          knowledge-search = pkgs.callPackage ./nix/knowledge-search-package.nix {
            src = "${self}/knowledge-search";
          };

          example-auto-extensions = extensionBundle {
            inherit pkgs;
            name = "pi-auto-extensions";
            packageName = "pi-auto-extensions";
            extensions = [
              "questionnaire"
              "fetch"
              "modal-editor"
              "pdf"
              "slow-mode"
              "ssh"
              "sandbox"
              "auto"
              "subagent-finalizer"
            ];
          };
        }
        // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux (
          let
            # Stable nixpkgs lacks installAgentSkills. Import only these upstream packages
            # with the existing newer package set, avoiding eager flake package evaluation.
            toolPkgs = nixpkgs-pi.legacyPackages.${system};
            tools = llm-agents-terminal-tools;
            toolArgs = {
              flake = tools;
              versionCheckHomeHook = toolPkgs.callPackage (
                tools + "/packages/versionCheckHomeHook/package.nix"
              ) { };
            };
          in
          {
            herdr-core = toolPkgs.callPackage (tools + "/packages/herdr-core/package.nix") toolArgs;
            herdr = toolPkgs.callPackage (tools + "/packages/herdr/package.nix") toolArgs;
          }
        )
        // pkgs.lib.optionalAttrs (hasTlx system) {
          tlx = pkgs.callPackage ./nix/tlx.nix {
            inherit (self.packages.${system}) apalache-tla-modules;
          };
          # Explicit lifecycle pre-merge/nightly job, never in the default checks set.
          lifecycle-recovery-deep = import ./nix/spec-lifecycle-recoverability-check.nix {
            inherit self pkgs;
            inherit (self.packages.${system})
              tlx
              tlc
              apalache
              apalache-tla-modules
              ;
            tier = "deep";
          };
        }
      );

      formatter = forAllSystems (system: (treefmtFor system).config.build.wrapper);

      devShells = forAllSystems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
        in
        {
          quint = pkgs.mkShell {
            packages = [
              pkgs.quint
              pkgs.git
              pkgs.tmux
              pkgs.nodejs
              pkgs.typescript
              self.packages.${system}.quint-language-server
              self.packages.${system}.tlc
              self.packages.${system}.apalache
              pkgs.jre
            ]
            ++ pkgs.lib.optional (hasTlx system) self.packages.${system}.tlx;
            TLA2TOOLS_JAR = self.packages.${system}.tlc.jar;
            CLASSPATH = self.packages.${system}.tlc.classpath;
            TLX_PATH = "${self.packages.${system}.apalache-tla-modules}/tla2sany/StandardModules";
          };
        }
      );

      checks = forAllSystems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
          piPackage = self.packages.${system}.pi;
        in
        (import ./nix/checks.nix {
          inherit
            self
            pkgs
            pi-mcp-adapter
            pi-openai-fast-mode
            piPackage
            ;
        })
        // {
          pi-claude-bridge = self.packages.${system}.pi-claude-bridge;
          format = (treefmtFor system).config.build.check self;
          agentsh-mode = import ./nix/agentsh-mode-check.nix { inherit self pkgs; };
          extension-settings = import ./nix/extension-settings-check.nix { inherit self pkgs; };
          issue = import ./nix/issue-check.nix { inherit self pkgs; };
          auto = import ./nix/auto-check.nix { inherit self pkgs; };
          knowledge-search = import ./nix/knowledge-search-check.nix { inherit self pkgs; };
          modal-editor = import ./nix/modal-editor-check.nix { inherit self pkgs; };
          openai-accounts-module = import ./nix/openai-accounts-module-check.nix {
            inherit self pkgs;
          };
          observability = import ./nix/observability-check.nix { inherit self pkgs; };
          subagent-fast = import ./nix/subagent-check.nix {
            inherit self pkgs;
            piPackage = piPackage.override { useBun = false; };
            tier = "fast";
          };
          subagent-finalizer = import ./nix/subagent-finalizer-check.nix { inherit self pkgs; };
          undefined-names = import ./nix/undefined-names-check.nix { inherit self pkgs; };
          quint-language-server = import ./nix/quint-language-server-check.nix {
            inherit self pkgs;
          };
        }
        # Match the native-release checks. Upstream Pi has no x86_64-darwin binary.
        //
          pkgs.lib.optionalAttrs
            (builtins.elem system [
              "x86_64-linux"
              "aarch64-linux"
              "aarch64-darwin"
            ])
            {
              workflows-runtime = import ./nix/workflows-runtime-check.nix {
                inherit pkgs self;
                piPackage = self.packages.${system}.pi;
                extensionBundle = self.packages.${system}.default;
              };
              paseo-bridge-contract = import ./nix/paseo-bridge-contract-check.nix {
                inherit pkgs;
                extensionBundle = self.packages.${system}.default;
              };
              btw-runtime = import ./nix/btw-runtime-check.nix {
                inherit pkgs;
                piPackage = self.packages.${system}.pi;
                extensionBundle = self.packages.${system}.default;
              };
              openai-accounts-runtime = import ./nix/openai-accounts-runtime-check.nix {
                inherit self pkgs;
                piPackage = self.packages.${system}.pi;
                extensionBundle = self.packages.${system}.default;
              };
            }
        // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          goals-taskwarrior = import ./nix/goals-taskwarrior-check.nix { inherit self pkgs; };
          background-job = import ./nix/background-job-check.nix { inherit self pkgs; };
        }
      );

      releaseChecks = forAllSystems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
        in
        {
          extension-link-migration = import ./nix/extension-link-migration-check.nix {
            inherit self pkgs home-manager;
          };
          sandbox = import ./nix/sandbox-check.nix { inherit self pkgs; };
          subagent = import ./nix/subagent-check.nix {
            inherit self pkgs;
            piPackage =
              if pkgs.stdenv.hostPlatform.isLinux then
                nixpkgs-pi.legacyPackages.${system}.pi-coding-agent
              else
                null;
          };
        }
        // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          subagent-profiles = import ./nix/subagent-profiles-check.nix {
            inherit self pkgs;
            piPackage = self.packages.${system}.pi;
            extensionBundle = self.packages.${system}.default;
          };
        }
        # Upstream Pi's standalone nativeTargets omits x86_64-darwin. Do not
        # advertise native-release checks there; pure configuration checks remain.
        //
          pkgs.lib.optionalAttrs
            (builtins.elem system [
              "x86_64-linux"
              "aarch64-linux"
              "aarch64-darwin"
            ])
            {
              pi-run-cancellation = import ./nix/pi-run-cancellation-check.nix {
                inherit pkgs;
                piPackage = self.packages.${system}.pi;
              };
              pi-command-feedback = import ./nix/pi-command-feedback-check.nix {
                inherit pkgs;
                piPackage = self.packages.${system}.pi;
              };
              goal-fresh-prompt = import ./nix/goal-fresh-prompt-check.nix {
                inherit self pkgs;
                piPackage = self.packages.${system}.pi;
              };
              idle-context-runtime = import ./nix/idle-context-runtime-check.nix {
                inherit self;
                piPackage = self.packages.${system}.pi;
              };
            }
        // pkgs.lib.optionalAttrs (hasTlx system) {
          tlc-toolchain = import ./nix/tlc-toolchain-check.nix {
            inherit pkgs;
            inherit (self.packages.${system}) tlx tlc apalache;
          };
          spec-lifecycle-recoverability = import ./nix/spec-lifecycle-recoverability-check.nix {
            inherit self pkgs;
            inherit (self.packages.${system})
              tlx
              tlc
              apalache
              apalache-tla-modules
              ;
          };
        }
        // import ./nix/spec-check.nix { inherit self pkgs; }
      );

      apps = forAllSystems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
        in
        {
          spec = {
            type = "app";
            program = "${
              import ./nix/spec-app.nix {
                inherit pkgs;
                pi = self.packages.${system}.pi;
              }
            }/bin/spec";
          };
        }
      );

      homeManagerModules.default = import ./nix/module.nix {
        inherit self pi-mcp-adapter pi-openai-fast-mode;
      };
    };
}
