{ self, pkgs }:
pkgs.runCommand "pi-undefined-names" { nativeBuildInputs = [ pkgs.ripgrep ]; } ''
  cd ${self}
  call='(?-u)\b(spawn|exec(File)?)(Sync|Async)?\s*\(\s*'
  call+='(["\x27`]([^"\x27`\n]*/)?tmux(\s[^"\x27`\n]*)?["\x27`]|'
  call+='([\w$]+\.)*[\w$]*(?i:tmux)[\w$]*)\s*[,)]'
  shell='(?-u)(^\s*|[=,(+]\s*|\breturn\s+)["\x27`]?'
  shell+='(exec\s+)?([^"\x27`\s]*/)?tmux["\x27`]?\s+(-[A-Za-z]|[a-z]+-[a-z]+|'
  shell+='[a-z]+(\s+-|["\x27`;\r\n]|$))'
  if rg --threads 1 --line-number --with-filename --multiline \
    --glob '*.{ts,tsx,mts,cts,js,mjs,cjs,sh,nix}' \
    --glob '!**/{terminal,node_modules,test,tests,fixtures,spec}/**' \
    --glob '!**/*{.test.,-test-,-fixture.,-tests.}*' --glob '!nix/*-check*' \
    -e "$call" -e "$shell" .; then
    echo 'Direct tmux commands belong in terminal.' >&2
    exit 1
  else
    status=$?
    [ "$status" = 1 ] || exit "$status"
  fi
  ln -s ${self.packages.${pkgs.stdenv.hostPlatform.system}.default} "$out"
''
