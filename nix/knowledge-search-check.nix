{ pkgs, self }:
let
  packageMetadata = builtins.fromJSON (builtins.readFile "${self}/knowledge-search/package.json");
  runtimeCheck = pkgs.buildNpmPackage {
    pname = "pi-knowledge-search-tests";
    src = "${self}/knowledge-search";
    inherit (packageMetadata) version;
    npmDepsHash = "sha256-Wfk+IdaPUE5GqxVU6WKaeqZVrzaH9lMytTbkPbptLbg=";
    dontNpmBuild = true;

    nativeBuildInputs = [ pkgs.nodejs ];
    doCheck = true;
    checkPhase = ''
      runHook preCheck
      mkdir -p "$TMPDIR/home" "$TMPDIR/data" "$TMPDIR/state" "$TMPDIR/agent" ../shared
      cp ${self}/shared/agentsh-mode.ts ../shared/
      cp ${self}/shared/extension-defaults.ts ../shared/
      cp ${self}/shared/extension-config-manifest.json ../shared/
      env -i \
        HOME="$TMPDIR/home" \
        USER=theo \
        LOGNAME=theo \
        PI_CODING_AGENT_DIR="$TMPDIR/agent" \
        XDG_DATA_HOME="$TMPDIR/data" \
        XDG_STATE_HOME="$TMPDIR/state" \
        TMPDIR="$TMPDIR" \
        PATH="${pkgs.nodejs}/bin:${pkgs.coreutils}/bin" \
        ${pkgs.nodejs}/bin/node --import tsx --test-isolation=none --test ./*.test.ts
      runHook postCheck
    '';

    installPhase = ''
      mkdir -p "$out"
      touch "$out/passed"
    '';
  };

  bundle =
    import ./mk-extension-bundle.nix
      {
        inherit self;
        lib = pkgs.lib;
      }
      {
        inherit pkgs;
        extensions = [ "knowledge-search" ];
      };
in
pkgs.runCommand "pi-knowledge-search-behavior-check"
  {
    nativeBuildInputs = [ pkgs.jq ];
  }
  ''
    mkdir -p "$TMPDIR/home" "$TMPDIR/data" "$TMPDIR/state" "$TMPDIR/agent"
    test -f ${runtimeCheck}/passed
    test -f ${bundle}/knowledge-search/index.ts
    test -f ${bundle}/shared/extension-defaults.ts
    test "$(jq '[.pi.extensions[] | select(. == "knowledge-search")] | length' \
      ${bundle}/package.json)" -eq 1
    test -d ${bundle}/knowledge-search/node_modules
    test ! -e ${bundle}/knowledge-search/config.test.ts
    env -i \
      HOME="$TMPDIR/home" \
      USER=theo \
      LOGNAME=theo \
      PI_CODING_AGENT_DIR="$TMPDIR/agent" \
      XDG_DATA_HOME="$TMPDIR/data" \
      XDG_STATE_HOME="$TMPDIR/state" \
      TMPDIR="$TMPDIR" \
      PATH="${pkgs.nodejs}/bin:${pkgs.coreutils}/bin" \
      ${pkgs.nodejs}/bin/node --input-type=module -e '
        import assert from "node:assert/strict";
        import { createRequire } from "node:module";
        const require = createRequire(`${bundle}/knowledge-search/index.ts`);
        const dependencies = [
          "remark-frontmatter",
          "remark-parse",
          "stream-json",
          "unified",
        ];
        for (const dependency of dependencies) {
          assert.ok(require.resolve(dependency));
        }
        for (const developmentDependency of ["tsx", "esbuild", "typebox"]) {
          assert.throws(() => require.resolve(developmentDependency, {
            paths: [`${bundle}/knowledge-search`],
          }));
        }
      '
    touch "$out"
  ''
