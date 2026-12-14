runHook preInstall
mkdir -p "$out"
cp -r src assets node_modules package.json README.md LICENSE "$out/"
runHook postInstall
