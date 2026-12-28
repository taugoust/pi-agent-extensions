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
  # Standalone source entrypoints bundled with their import closure.
  entries ? [ ],
  packageName ? name,
}:

let
  registry = import ./extension-registry.nix { inherit self pi-mcp-adapter pi-openai-fast-mode; };
  # The checks need the TypeScript JS API. From TypeScript 7, nixpkgs' `typescript` is the native
  # compiler without it, and the 5.x line is `typescript_5`.
  typescript = pkgs.typescript_5 or pkgs.typescript;
  sdk = (self.packages.${pkgs.stdenv.hostPlatform.system}.pi.override { useBun = false; });
  sdkRoot = "${sdk}/lib/node_modules/@earendil-works/pi-coding-agent";
  typeDependencies = import ./production-type-dependencies.nix { inherit pkgs; };
  checkTools = pkgs.runCommand "pi-production-check" { } ''
    mkdir -p "$out"
    cp ${./production-check.mjs} "$out/production-check.mjs"
    cp ${./import-closure.mjs} "$out/import-closure.mjs"
  '';
  terminal = import ./btw-terminal.nix {
    inherit
      pkgs
      sdkRoot
      typeDependencies
      typescript
      checkTools
      ;
    src = "${self}/btw";
    sharedSource = "${self}/shared";
  };
  workerInitializers = lib.optional (builtins.elem "subagent" selectedExtensions) {
    binding = "worker";
    path = "./subagent/tui-worker-extension.ts";
  };
  initializers =
    lib.imap0 (index: entry: {
      binding = "extension${toString index}";
      path = "./${entry.manifestPath}/${entry.entrypoint or "index.ts"}";
    }) extensionEntries
    ++ workerInitializers;
  entrySource = ''
    import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
    ${lib.concatMapStringsSep "\n" (
      entry: "import ${entry.binding} from ${builtins.toJSON entry.path};"
    ) initializers}
    export default async function extensions(pi: ExtensionAPI) {
      ${lib.concatMapStringsSep "\n" (entry: "await ${entry.binding}(pi);") initializers}
    }
  '';

  extensionRegistry = registry.extensions;
  skillRegistry = registry.skills;

  selectedExtensions = registry.resolveExtensions extensions;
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

  packagedEntries = builtins.filter (entry: entry ? package) extensionEntries;
  sourceEntries = builtins.filter (
    entry:
    (!(entry ? package) && lib.hasPrefix "${self}/" (toString entry.source))
    || builtins.elem entry.name [
      "knowledge-search"
      "session-search"
    ]
  ) extensionEntries;
  copyExtensionCommands =
    lib.concatMapStringsSep "\n"
      (entry: ''
        mkdir -p "$out/$(dirname ${lib.escapeShellArg entry.manifestPath})"
        cp -R ${lib.escapeShellArg entry.source} "$out/${entry.manifestPath}"
        chmod -R u+rwX "$out/${entry.manifestPath}"
      '')
      (
        packagedEntries
        ++ builtins.filter (
          entry: !(entry ? package) && !(lib.hasPrefix "${self}/" (toString entry.source))
        ) extensionEntries
      );
  entryRoots =
    map (entry: "${entry.manifestPath}/${entry.entrypoint or "index.ts"}") sourceEntries
    ++ map (entry: lib.removePrefix "./" entry.path) workerInitializers
    ++ entries;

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
      extensions = lib.optional (extensionEntries != [ ]) "index.ts";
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
  pkgs.runCommand name
    {
      nativeBuildInputs = [
        pkgs.nodejs_24
        typescript
      ];
    }
    ''
      set -euo pipefail
      mkdir -p "$out"
      sourceRoot=${self}
      generatedArguments=()
      ${lib.optionalString (builtins.elem "btw" selectedExtensions) ''
        sourceRoot="$PWD/source"
        cp -R ${self} "$sourceRoot"
        chmod -R u+rwX "$sourceRoot"
        rm "$sourceRoot/btw/candidate-runtime.ts"
        rm -r "$sourceRoot/btw/candidate"
        cp ${terminal}/candidate-runtime.d.ts "$sourceRoot/btw/"
        cp -R ${terminal}/candidate "$sourceRoot/btw/candidate"
        chmod -R u+rwX "$sourceRoot/btw"
        generatedArguments=(--metafile ${terminal}/metafile.json)
      ''}

      ${copyExtensionCommands}
      ${lib.optionalString (entryRoots != [ ]) ''
        export NODE_PATH=${typescript}/lib/node_modules
        node ${./import-closure.mjs} "$sourceRoot" ${
          lib.concatMapStringsSep " " lib.escapeShellArg entryRoots
        } "''${generatedArguments[@]}" > closure.files
        while IFS= read -r -d $'\0' file; do
          mkdir -p "$out/$(dirname "$file")"
          cp "$sourceRoot/$file" "$out/$file"
        done < closure.files
      ''}
      ${lib.optionalString (builtins.elem "btw" selectedExtensions) ''
        cp ${terminal}/candidate-runtime.js ${terminal}/candidate-runtime.d.ts "$out/btw/"
        cp -R ${terminal}/candidate "$out/btw/"
        mkdir -p "$out/btw/terminal-licenses"
        cp -R ${terminal}/licenses/. "$out/btw/terminal-licenses/"
      ''}
      ${copySkillCommands}

      cat > "$out/index.ts" <<'EOF'
      ${entrySource}
      EOF
      ${lib.optionalString (initializers != [ ]) ''
        substituteInPlace "$out/index.ts" --replace-fail '"./' '"'"$out"'/'
      ''}
      cat > "$out/package.json" <<'EOF'
      ${builtins.toJSON manifest}
      EOF
      export NODE_PATH=${typescript}/lib/node_modules
      node --preserve-symlinks ${checkTools}/production-check.mjs \
        "$out" ${sdkRoot} ${typeDependencies} "''${generatedArguments[@]}"
    ''
