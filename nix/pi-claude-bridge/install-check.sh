runHook preInstallCheck
cd "$out"
test -f src/index.ts
test ! -e node_modules/@earendil-works/pi-coding-agent
node --input-type=module -e '
  await import("@anthropic-ai/claude-agent-sdk");
  await import("@modelcontextprotocol/sdk/types.js");
  await import("cc-session-io");
'
runHook postInstallCheck
