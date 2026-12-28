{ pkgs, herdr-core }:

pkgs.runCommand "herdr-core-check"
  {
    nativeBuildInputs = [ pkgs.python3 ];
  }
  ''
    timeout 30s python3 ${./check.py} ${herdr-core}/bin/hc ${herdr-core.version}
    touch "$out"
  ''
