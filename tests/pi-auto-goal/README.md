# Pi Auto Goal integration harness

No flake check runs the live harness in this directory. It needs a nix-config checkout for the
`pi-auto` and `pi-auto-worker` packages, the MicroVM profile and the sudo shim. It also starts a
real VM, so run it by hand on a host that can run Pi Auto.

- `nix-builder.nix` builds the test packages and the `integrationRunner`.
- `run-private-tmux.sh` runs `runtime.integration.mjs` in a private tmux server.
- `fake-pi.sh` wraps the installed Pi with the offline `mock-provider.mjs`.

Build the runner from the root of this checkout. It uses this flake's `example-auto-extensions`
bundle, which is close to nix-config's Pi Auto bundle.

```sh
nix build --impure -L --expr '
  let
    self = builtins.getFlake "path:${toString ./.}";
  in
  (import ./tests/pi-auto-goal/nix-builder.nix {
    nixConfigSource = /path/to/nix-config;
    piAutoExtensions = self.packages.x86_64-linux.example-auto-extensions;
    mockProviderSource = ./tests/pi-auto-goal/mock-provider.mjs;
  }).integrationRunner'
./result/bin/pi-auto-goal-integration
```

The runner writes its logs to `plans/pi-auto-goal/evidence` unless `PI_AUTO_GOAL_EVIDENCE_DIR` is
set.

The other files here run in the `workflows-runtime` and `subagent` checks. nix-config's
`pi-auto-goal-resource-contract` and `pi-auto-goal-resource-go-cli-compat` checks run
`resource-report-contract.mjs` against the packaged worker's report. `resource-report-fixture.mjs`
loads a report that the real Nix adapter generated. Its JSON file is kept byte for byte, so
formatters skip `*.generated.json`.
