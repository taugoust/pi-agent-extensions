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
    map (entry: "${entry.manifestPath}/${entry.entrypoint or "index.ts"}") sourceEntries ++ entries;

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
  pkgs.runCommand name
    {
      nativeBuildInputs = [
        pkgs.nodejs
        pkgs.typescript
      ];
    }
    ''
      set -euo pipefail
      mkdir -p "$out"

      ${copyExtensionCommands}
      ${lib.optionalString (entryRoots != [ ]) ''
        export NODE_PATH=${pkgs.typescript}/lib/node_modules
        node ${./import-closure.mjs} ${self} ${
          lib.concatMapStringsSep " " lib.escapeShellArg entryRoots
        } > closure.files
        while IFS= read -r -d $'\0' file; do
          mkdir -p "$out/$(dirname "$file")"
          cp "${self}/$file" "$out/$file"
        done < closure.files
      ''}
      ${copySkillCommands}

      cat > "$out/package.json" <<'EOF'
      ${builtins.toJSON manifest}
      EOF
    ''
