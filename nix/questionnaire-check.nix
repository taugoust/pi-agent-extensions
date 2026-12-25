{ self, pkgs }:
let
  moduleResult = (import ./module-test-harness.nix { inherit self pkgs; }).evaluate {
    agentDir = ".pi/agent";
    extensions.questionnaire.enable = true;
  };
  moduleFiles = moduleResult.home.file;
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
    moduleFileNames = toString (builtins.attrNames moduleFiles);
    moduleShared = moduleFiles.".pi/agent/extensions/shared".source;
    moduleQuestionnaire = moduleFiles.".pi/agent/extensions/questionnaire".source;
    nativeBuildInputs = [
      pkgs.nodejs
      pkgs.typescript
    ];
  }
  ''
    source ${./questionnaire-check.sh}
  ''
