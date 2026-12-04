{ self, pkgs }:

pkgs.runCommand "lifecycle-quint-check"
  {
    nativeBuildInputs = [
      pkgs.nodejs
      pkgs.quint
    ];
  }
  ''
    source ${./lifecycle-quint-check.sh} ${self}
  ''
