# The Paseo bridge is packaged separately and reads these globals from the
# installed bundle. Removing one breaks the bridge without breaking any check
# here, so every key must still appear in a shipped (non-test) file.
{ pkgs, extensionBundle }:
let
  keys = [
    "__paeAccountControlsV1"
    "__paeBtwV1"
    "__paeCanonicalTaskNameV1"
    "__paeHarnessReadOnlyV1"
    "__paeManagedArchiveV1"
    "__paeObservabilityV1"
    "__PAE_PERMISSION_GATE_OPERATOR_V1__"
    "__paeSessionRoutingV1"
    "__paeSubagentRoutingV1"
    "__paeWorkflowsV1"
    "__piFastModeControlV1"
    "__piIdleContextPreflightV1"
    "__piSlowModeControlV1"
  ];
in
pkgs.runCommand "paseo-bridge-contract-check" { nativeBuildInputs = [ pkgs.ripgrep ]; } ''
  missing=0
  for key in ${pkgs.lib.escapeShellArgs keys}; do
    if ! rg -q -F -L --glob '!**/tests/**' --glob '!*.test.*' -- "$key" ${extensionBundle}; then
      echo "missing Paseo bridge contract key: $key"
      missing=1
    fi
  done
  [ "$missing" = 0 ]
  rg -q -F 'async watches(input)' ${extensionBundle}/background-job/index.ts
  touch "$out"
''
