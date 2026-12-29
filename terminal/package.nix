{
  lib,
  stdenvNoCC,
  nodejs,
  typescript,
  typescript_5 ? typescript,
  licenseFile ? ../LICENSE,
}:
let
  metadata = builtins.fromJSON (builtins.readFile ./package.json);
in
stdenvNoCC.mkDerivation {
  pname = "pi-terminal";
  inherit (metadata) version;
  src = ./.;

  nativeBuildInputs = [ typescript_5 ];

  buildPhase = ''
    runHook preBuild
    tsc -p .
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/nix-support"
    cp -R dist package.json "$out/"
    cp ${licenseFile} "$out/LICENSE"
    substitute ${./setup-hook.sh} "$out/nix-support/setup-hook" --subst-var out
    runHook postInstall
  '';

  doInstallCheck = true;
  nativeInstallCheckInputs = [ nodejs ];
  installCheckPhase = ''
    runHook preInstallCheck
    mkdir consumer
    cd consumer
    source "$out/nix-support/setup-hook"
    runHook postConfigure
    cat > consumer.mts <<'TS'
    import { TmuxTerminal } from "@taugoust/pi-terminal/tmux";
    import { HcTerminal } from "@taugoust/pi-terminal/hc";
    import { resolveHcEndpoint } from "@taugoust/pi-terminal/hc-endpoint";
    import { HerdrPlacement } from "@taugoust/pi-terminal/herdr";
    import { TmuxTopologyBackend, HerdrTopologyBackend,
      type TerminalTopologyBackend } from "@taugoust/pi-terminal/topology";
    import type { TerminalBackend, TerminalHost } from "@taugoust/pi-terminal/types";
    import { hcTerminalId, herdrProjectId, herdrWorkspaceId,
      type TerminalPresentation, type HerdrPresentation } from "@taugoust/pi-terminal/presentation";
    const backend: TerminalBackend = new TmuxTerminal("/tmux");
    const host = (): Promise<TerminalHost> => HcTerminal.discover({ socketPath: "/hc.sock" });
    const endpoint: () => Promise<string> = resolveHcEndpoint;
    const placement = new HerdrPlacement("/hc");
    const topology: TerminalTopologyBackend[] = [
      new TmuxTopologyBackend("/tmux"),
      new HerdrTopologyBackend({ executable: "/herdr", hcExecutable: "/hc" }),
    ];
    const presentationIds = (ref: TerminalPresentation, viewer: HerdrPresentation): string[] =>
      ref.backend === "hc"
        ? [hcTerminalId(ref), herdrProjectId(viewer), herdrWorkspaceId(viewer)] : [];
    TS
    tsc --strict --skipLibCheck --module nodenext --target es2022 consumer.mts
    node --no-experimental-strip-types consumer.mjs
    runHook postInstallCheck
  '';

  meta = {
    description = metadata.description;
    license = lib.licenses.mit;
    platforms = lib.platforms.unix;
  };
}
