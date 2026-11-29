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
      audit="$TMPDIR/knowledge-search-env-audit.mjs"
      cat > "$audit" <<'EOF'
      import assert from "node:assert/strict";
      import { readFileSync } from "node:fs";

      const expected = {
        HOME: process.env.HOME,
        USER: "theo",
        LOGNAME: "theo",
        PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
        XDG_DATA_HOME: process.env.XDG_DATA_HOME,
        XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      };
      for (const [name, value] of Object.entries(expected)) {
        assert.ok(value, `''${name} must be set`);
        assert.equal(process.env[name], value, `''${name} must match its isolated value`);
      }
      for (const name of ["HOME", "PI_CODING_AGENT_DIR", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
        assert.ok(
          expected[name].startsWith(`''${process.env.TMPDIR}/`),
          `''${name} must be isolated under TMPDIR`
        );
      }
      if (process.platform === "linux") {
        const entries = readFileSync("/proc/self/environ", "utf8").split("\0");
        const environment = new Map(entries.filter(Boolean).map((entry) => {
          const separator = entry.indexOf("=");
          return [entry.slice(0, separator), entry.slice(separator + 1)];
        }));
        for (const [name, value] of Object.entries(expected)) {
          assert.equal(environment.get(name), value, `''${name} missing from /proc/self/environ`);
        }
      }
      EOF
      env -i \
        HOME="$TMPDIR/home" \
        USER=theo \
        LOGNAME=theo \
        PI_CODING_AGENT_DIR="$TMPDIR/agent" \
        XDG_DATA_HOME="$TMPDIR/data" \
        XDG_STATE_HOME="$TMPDIR/state" \
        TMPDIR="$TMPDIR" \
        PATH="${pkgs.nodejs}/bin:${pkgs.coreutils}/bin" \
        NODE_OPTIONS="--import=$audit" \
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
pkgs.runCommand "pi-knowledge-search-behavior-check" { } ''
  mkdir -p "$TMPDIR/home" "$TMPDIR/data" "$TMPDIR/state" "$TMPDIR/agent"
  test -f ${runtimeCheck}/passed
  test -f ${bundle}/knowledge-search/index.ts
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
      import { readFileSync } from "node:fs";
      import { createRequire } from "node:module";
      const expected = {
        HOME: process.env.HOME,
        USER: "theo",
        LOGNAME: "theo",
        PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
        XDG_DATA_HOME: process.env.XDG_DATA_HOME,
        XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      };
      for (const [name, value] of Object.entries(expected)) {
        assert.ok(value);
        assert.equal(process.env[name], value);
      }
      if (process.platform === "linux") {
        const entries = readFileSync("/proc/self/environ", "utf8").split("\0");
        const environment = new Map(entries.filter(Boolean).map((entry) => {
          const separator = entry.indexOf("=");
          return [entry.slice(0, separator), entry.slice(separator + 1)];
        }));
        for (const [name, value] of Object.entries(expected)) {
          assert.equal(environment.get(name), value);
        }
      }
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
