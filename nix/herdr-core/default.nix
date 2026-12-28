{
  lib,
  rustPlatform,
  fetchFromGitHub,
  callPackage,
  runCommand,
  zig_0_16,
  git,
  just,
}:

let
  version = "0.1.23";
  src = fetchFromGitHub {
    owner = "herdrdev";
    repo = "herdr-core";
    # Release commit d21484342a1431b018f41e753b328ad049983649.
    tag = "v${version}";
    fetchSubmodules = true;
    hash = "sha256-WIVxDba9IIr4sjIxJLrMcz2fAwVrvG6BWJgsSL6vJnM=";
  };
  # Ghostty's generated fixed-output fetchers include the transitive Zig dependencies.
  # Materialise the system package directory as upstream Herdr's Nix build does.
  zigDeps = callPackage "${src}/vendor/ghostty/build.zig.zon.nix" {
    name = "herdr-core-ghostty-zig-deps";
    linkFarm =
      name: entries:
      runCommand name { } ''
        mkdir -p "$out"
        ${lib.concatMapStringsSep "\n" (entry: ''
          cp -rL ${entry.path} "$out/${entry.name}"
        '') entries}
      '';
  };
in
rustPlatform.buildRustPackage {
  pname = "herdr-core";
  inherit version src;

  cargoHash = "sha256-vZqzquKU41j3NeEGdzJc/EvTSaz/JDXiHFRlQ9nE0Ls=";
  cargoBuildFlags = [
    "-p"
    "herdr-core"
  ];

  nativeBuildInputs = [
    git
    just
  ];
  # The upstream justfile runs lint/tests and its install recipe restarts a user core.
  # Build and install through the Cargo hooks instead.
  dontUseJustBuild = true;
  dontUseJustCheck = true;
  dontUseJustInstall = true;

  env.ZIG = lib.getExe zig_0_16;

  # hc's build script does not yet expose Herdr's system-package-directory option.
  # Pass the prefetched dependencies to Zig rather than allowing network fetches.
  postPatch = ''
    substituteInPlace crates/ghostty-vt/build.rs \
      --replace-fail '.arg("--prefix")' \
        '.arg("--system").arg("${zigDeps}").arg("--prefix")'
  '';

  preBuild = ''
    export ZIG_GLOBAL_CACHE_DIR="$TMPDIR/zig-global-cache"
    export ZIG_LOCAL_CACHE_DIR="$TMPDIR/zig-local-cache"
  '';

  postInstall = ''
    ln -s herdr-core "$out/bin/hc"
  '';

  # The separate smoke check exercises only a private server, not upstream's full suite.
  doCheck = false;

  meta = {
    description = "Persistent terminal runtime for coding agents";
    homepage = "https://github.com/herdrdev/herdr-core";
    license = lib.licenses.asl20;
    mainProgram = "hc";
    platforms = [ "x86_64-linux" ];
  };
}
