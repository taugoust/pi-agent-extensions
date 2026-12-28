{ self, pkgs }:
let
  inherit (pkgs) lib;
  inherit (import ./module-test-harness.nix { inherit self pkgs; }) evaluate valid;
  make =
    accounts: usage:
    evaluate {
      agentDir = ".config/fixture-pi";
      extensions.accounts.enable = accounts;
      extensions.usage.enable = usage;
    };
  both = make true true;
  accountsOnly = make true false;
  usageOnly = make false true;
  neither = make false false;
  files = config: config.home.file;
  root = ".config/fixture-pi";
  entryPath = "${root}/extensions/index.ts";
  bundle = config: builtins.dirOf (toString (files config).${entryPath}.source);
  registry = import ./extension-registry.nix { inherit self; };
  flockPackage = if pkgs.stdenv.hostPlatform.isDarwin then pkgs.flock else pkgs.util-linux;
in
# Package and module selections share the same compatibility dependency closure.
assert lib.elem "openai-accounts" (registry.resolveExtensions [ "openai-usage" ]);
assert !(lib.elem "openai-usage" (registry.resolveExtensions [ "openai-accounts" ]));
assert lib.all valid [
  both
  accountsOnly
  usageOnly
  neither
];
assert lib.all (config: (files config) ? ${entryPath}) [
  both
  accountsOnly
  usageOnly
];
assert lib.all
  (cfg: lib.elem flockPackage cfg.home.packages && !(lib.elem pkgs.tmux cfg.home.packages))
  [
    both
    accountsOnly
    usageOnly
  ];
assert (files both) ? ${"${root}/defaults/openai-accounts.json"};
assert (files both) ? ${"${root}/defaults/openai-usage.json"};
assert (files accountsOnly) ? ${"${root}/defaults/openai-accounts.json"};
assert !((files accountsOnly) ? ${"${root}/defaults/openai-usage.json"});
# The legacy usage option now installs the account UI, without a /usage command.
assert (files usageOnly) ? ${"${root}/defaults/openai-accounts.json"};
assert !((files neither) ? ${"${root}/defaults/openai-accounts.json"});
assert !((files neither) ? ${"${root}/defaults/openai-usage.json"});
# Enabling account controls must never declare credentials or an account store,
# nor silently take over the user's native settings/models files.
assert lib.all
  (
    config:
    lib.all (name: name == "${root}" || lib.hasPrefix "${root}/" name) (
      builtins.attrNames (files config)
    )
    && lib.all (name: !((files config) ? ${"${root}/${name}"})) [
      "auth.json"
      "oauth.json"
      "accounts.json"
      "pi-accounts.json"
      "pi-codex-accounts.json"
      "codex-accounts.json"
      "settings.json"
      "models.json"
    ]
    && config.home.sessionVariables.PI_CODING_AGENT_DIR == "/fixture-home/${root}"
  )
  [
    both
    accountsOnly
    usageOnly
    neither
  ];
pkgs.runCommand "openai-accounts-module-contract" { } ''
  test -f ${bundle both}/openai-accounts/index.ts
  test -f ${bundle both}/openai-usage/index.ts
  test -f ${bundle both}/shared/account-controls.ts
  test ! -f ${bundle accountsOnly}/openai-usage/index.ts
  printf '%s\n' \
    'opt-in composition, canonical aliases, agentDir and credential non-ownership verified' \
    > "$out"
''
