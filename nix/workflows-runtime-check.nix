{
  pkgs,
  self,
  piPackage,
  extensionBundle,
}:
let
  bundle = import ./mk-extension-bundle.nix {
    inherit self;
    inherit (pkgs) lib;
  };
  workflowsOnly = bundle {
    inherit pkgs;
    name = "pi-workflows-only-runtime";
    extensions = [ "workflows" ];
  };
  sdk = piPackage.override { useBun = false; };
  subagentOnly = bundle {
    inherit pkgs;
    name = "pi-subagent-only-runtime";
    extensions = [ "subagent" ];
  };
in
pkgs.runCommand "workflows-immutable-runtime-check"
  {
    nativeBuildInputs = [
      pkgs.coreutils
      pkgs.nodejs_24
      pkgs.git
      pkgs.taskwarrior3
      pkgs.util-linux
    ];
  }
  ''
    # Node24 Pi matches the production runtime.
    source ${./workflows-runtime-check.sh} \
      ${self} ${sdk} ${extensionBundle} ${workflowsOnly} ${subagentOnly} \
      ${sdk}/lib/node_modules/@earendil-works/pi-coding-agent
    node ${self}/tests/extension-reload.mjs \
      ${sdk}/lib/node_modules/@earendil-works/pi-coding-agent
    node ${self}/tests/agentsh-accessor-jiti.mjs \
      ${sdk}/lib/node_modules/@earendil-works/pi-coding-agent
  ''
