# End-to-end NixOS VM tests. See nix/e2e/README.md.
#
# Each check boots one VM. Pi and the extensions are installed through the Home Manager module,
# as users get them, and run under systemd user and tmux. Everything is offline. The scripted
# `harness-test` provider (subagent/tui-worker-test-provider.ts) lets the in-VM driver play the
# model of every Pi, so scenarios drive real tool calls.
{
  pkgs,
  home-manager,
  # The source tree under test. Its Home Manager module and extensions are installed.
  paeSrc,
  # This tree. The driver, scenarios and scripted provider always come from here, so the same
  # tests can run against an older revision.
  e2eSrc,
  piPackage,
  quint,
}:
let
  inherit (pkgs) lib;
  # Keep runtime bundles stable when only scenarios or their result notes change.
  productSrc = builtins.path {
    path = toString paeSrc;
    name = "pae-e2e-product";
    filter =
      path: _type:
      let
        relative = lib.removePrefix "${toString paeSrc}/" (toString path);
      in
      relative != "nix/e2e" && relative != "HANDOFF.md";
  };
  driverSrc = builtins.path {
    path = "${e2eSrc}/nix/e2e/driver";
    name = "pae-e2e-scripts";
  };
  specSrc = builtins.path {
    path = "${e2eSrc}/spec";
    name = "pae-e2e-spec";
  };
  providerSrc = builtins.path {
    path = "${e2eSrc}/subagent/tui-worker-test-provider.ts";
    name = "pae-e2e-provider.ts";
  };
  protocolSrc = builtins.path {
    path = "${e2eSrc}/shared/tui-worker-protocol.ts";
    name = "pae-e2e-protocol.ts";
  };

  # Only test-built copies get this passive module-load marker. Production source and policy
  # are unchanged. Different copies make two real bundles so a stale CLI store path is visible.
  generation =
    revision:
    pkgs.runCommand "pae-e2e-generation-${revision}" { } ''
      cp -R ${productSrc} "$out"
      chmod -R u+w "$out"
      cat >> "$out/subagent/tui-worker-extension.ts" <<'EOF'
      import { writeFileSync as e2eWriteBundleMarker } from "node:fs";
      e2eWriteBundleMarker("/home/alice/e2e-worker-bundle-" + process.pid + ".json",
        JSON.stringify({ pid: process.pid, revision: "${revision}", at: Date.now() }));
      EOF
      # Passive entry observation only. The driver still creates the race with real tmux faults.
      ${pkgs.python3}/bin/python3 - "$out/subagent/tui-native.ts" <<'PY'
      import pathlib, sys
      path = pathlib.Path(sys.argv[1])
      text = path.read_text()
      signature = "  private async launchSuccessor("
      assert text.count(signature) == 1
      body = text.index("\n  ) {", text.index(signature)) + len("\n  ) {")
      marker = (
          '\n    writeFileSync("/home/alice/e2e-successor-" + process.pid + ".json",\n'
          '      JSON.stringify({ childId: c.childId, at: Date.now() }));'
      )
      path.write_text(text[:body] + marker + text[body:])
      PY
    '';
  paeModule =
    revision:
    import "${paeSrc}/nix/module.nix" {
      self.outPath = generation revision;
    };
  pi = lib.getExe piPackage;

  # Only the scripted provider and the constant it imports.
  provider = pkgs.runCommand "pae-e2e-provider" { } ''
    mkdir -p "$out/subagent" "$out/shared"
    cp ${providerSrc} "$out/subagent/tui-worker-test-provider.ts"
    cp ${protocolSrc} "$out/shared/tui-worker-protocol.ts"
  '';

  driver = pkgs.runCommand "pae-e2e-driver" { } ''
    mkdir -p "$out/lib" "$out/bin"
    cp -R ${driverSrc}/. "$out/lib/"
    cp -R ${specSrc} "$out/spec"
    cat > "$out/bin/e2e" <<EOF
    #!${pkgs.runtimeShell}
    exec ${pkgs.python3}/bin/python3 -I -u $out/lib/run.py "\$@"
    EOF
    chmod +x "$out/bin/e2e"
  '';

  # Tools the harness shells out to. They are on the tmux server's PATH, which every Pi,
  # worker and job inherits.
  runtimePath = lib.makeBinPath [
    piPackage
    pkgs.bash
    pkgs.coreutils
    pkgs.findutils
    pkgs.gnugrep
    pkgs.gnused
    pkgs.gawk
    pkgs.git
    pkgs.nodejs
    pkgs.procps
    pkgs.systemd
    pkgs.taskwarrior3
    pkgs.tmux
    pkgs.util-linux
  ];

  piHome =
    {
      extraSettings,
      extraExtensions ? { },
      bundleRevision ? "A",
    }:
    {
      imports = [ (paeModule bundleRevision) ];
      home.stateVersion = "26.05";
      programs.pi = {
        enable = true;
        package = piPackage;
        nativeConfigMode = "managed";
        settings = {
          defaultProvider = "harness-test";
          defaultModel = "mock";
          defaultProjectTrust = "always";
          quietStartup = true;
          compaction.enabled = false;
          extensions = [ "${provider}/subagent/tui-worker-test-provider.ts" ];
        };
        modelTiers.harness-test = {
          cheap = "mock";
          expensive = "gpt-6.1-sol";
        };
        extensions = lib.recursiveUpdate {
          subagent.enable = true;
          background-job.enable = true;
          workflows.enable = true;
          workflows.goals.taskData = "/home/alice/.local/share/pi-goals";
          progress.enable = true;
          reload-on-deploy.enable = true;
          questionnaire.enable = true;
          subagent.settings = extraSettings;
        } extraExtensions;
      };
    };

  mkTest =
    {
      name,
      # Scenario names, see nix/e2e/driver/scenarios.
      scenarios,
      # Extra driver arguments, such as the fuzz seed budget.
      args ? "",
      timeout ? 1200,
      memorySize ? 3072,
      cores ? 4,
      # Only reload scenarios need a second Home Manager and system evaluation.
      withDeploy ? false,
      # More extensions for this VM, as programs.pi.extensions.
      extraExtensions ? { },
    }:
    pkgs.testers.runNixOSTest {
      name = "pae-e2e-${name}";
      globalTimeout = timeout + 120;
      nodes.machine =
        { ... }:
        {
          imports = [ home-manager.nixosModules.home-manager ];
          system.stateVersion = "26.05";
          virtualisation = {
            inherit memorySize cores;
            diskSize = 4096;
          };
          users.users.alice = {
            isNormalUser = true;
            uid = 1000;
            home = "/home/alice";
            createHome = true;
            linger = true;
            # Only for the deploy in the reload scenarios.
            extraGroups = [ "wheel" ];
          };
          security.sudo.wheelNeedsPassword = false;
          home-manager.useGlobalPkgs = true;
          home-manager.users.alice = piHome {
            extraSettings = { };
            inherit extraExtensions;
          };
          # A deploy changes a managed default and switches the stable extension links to
          # bundle B. reload-on-deploy sees the same file switch as in a production deploy.
          specialisation = lib.optionalAttrs withDeploy {
            deploy.configuration = {
              home-manager.users.alice = lib.mkForce (piHome {
                extraSettings.defaultThinkingLevel = "off";
                bundleRevision = "B";
                inherit extraExtensions;
              });
            };
          };
          environment.systemPackages = [
            driver
            pkgs.tmux
            pkgs.git
            pkgs.jq
            pkgs.stress-ng
            pkgs.procps
          ];
          environment.etc."pae-e2e/env.json".text = builtins.toJSON {
            inherit pi;
            path = runtimePath;
            quint = lib.getExe quint;
            spec = "${driver}/spec";
          };
        };
      testScript = ''
        import os, shlex
        machine.start()
        machine.wait_for_unit("multi-user.target")
        machine.wait_for_unit("home-manager-alice.service")
        machine.wait_for_unit("user@1000.service")
        machine.wait_until_succeeds("test -S /run/user/1000/bus")
        scenarios = ${builtins.toJSON scenarios}
        driver = "e2e"
        # Development only: run the driver from a host checkout without rebuilding the VM.
        # Use the interactive or plain test driver outside the build sandbox.
        if os.environ.get("E2E_DEV_DRIVER"):
            machine.copy_from_host(os.environ["E2E_DEV_DRIVER"], "/tmp/e2e-dev")
            machine.succeed("chmod -R a+rX /tmp/e2e-dev")
            driver = "${pkgs.python3}/bin/python3 -I -u /tmp/e2e-dev/run.py"
            scenarios = os.environ.get("E2E_DEV_SCENARIOS", " ".join(scenarios)).split()
        command = driver + " " + " ".join(shlex.quote(s) for s in scenarios)
        command += " " + os.environ.get("E2E_DEV_ARGS", "${args}")
        status, output = machine.execute(
            "runuser -u alice -- env HOME=/home/alice XDG_RUNTIME_DIR=/run/user/1000 "
            "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus " + command + " 2>&1",
            timeout=int(os.environ.get("E2E_DEV_TIMEOUT", "${toString timeout}")),
        )
        print(output)
        machine.succeed(
            "mkdir -p /tmp/xchg-out && cp -R /home/alice/e2e-results/. /tmp/xchg-out/ || true"
        )
        machine.copy_from_machine("/tmp/xchg-out", "results")
        assert status == 0, "end-to-end scenarios failed, see the summary above"
      '';
    };
in
{
  inherit mkTest;
}
