const SYSTEM_PROMPT =
  "You answer quick side questions for a coding-agent user.\n\n" +
  "You have no tools. Use the provided conversation context only as background. " +
  "Answer the user's side question directly and concisely. " +
  "Do not claim to have changed files, run tools, or affected the main task. " +
  "If the context is insufficient, say what is unknown and give the best next step.";

export function buildSideThreadSystemPrompt(provider, sessionSystemPrompt) {
  if (provider === "claude-bridge" && !sessionSystemPrompt) {
    throw new Error(
      "Cannot start /btw with claude-bridge before a main turn has assembled its system prompt. " +
        "Run a main turn first. This workaround addresses pi-agent-extensions#639.",
    );
  }
  if (!sessionSystemPrompt) return SYSTEM_PROMPT;
  return (
    `${SYSTEM_PROMPT}\n\n<main_session_system_prompt>\n${sessionSystemPrompt}` +
    "\n</main_session_system_prompt>"
  );
}
