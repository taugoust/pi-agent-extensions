linkPiTerminal() {
  mkdir -p node_modules/@taugoust
  ln -sfn @out@ node_modules/@taugoust/pi-terminal
}

postConfigureHooks+=(linkPiTerminal)
