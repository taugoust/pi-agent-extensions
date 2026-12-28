{ self, pkgs }:
let
  moduleResult = (import ./module-test-harness.nix { inherit self pkgs; }).evaluate {
    agentDir = ".pi/agent";
    extensions.questionnaire.enable = true;
  };
  moduleFiles = moduleResult.home.file;
  moduleBundle = builtins.dirOf (toString moduleFiles.".pi/agent/extensions/index.ts".source);
  # The Auto host legitimately includes workflows. This check covers the standalone package.
  questionnaireBundle = self.lib.mkExtensionBundle {
    inherit pkgs;
    name = "questionnaire-check-bundle";
    extensions = [ "questionnaire" ];
  };
in
pkgs.runCommand "questionnaire-check"
  {
    src = self;
    fixtures = ./questionnaire-check;
    inherit questionnaireBundle;
    moduleShared = "${moduleBundle}/shared";
    moduleQuestionnaire = "${moduleBundle}/questionnaire";
    nativeBuildInputs = [
      pkgs.nodejs
      pkgs.typescript
    ];
  }
  ''
    source ${./questionnaire-check.sh}
  ''
