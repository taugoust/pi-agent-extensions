/**
 * Counts open AgentSH approval dialogs across extension copies. An approval can stay open for an
 * hour, so a UI wait for one must not hold unrelated results back.
 */
const KEY = "__paeAgentSHApprovalPromptsOpenV1";

function count(): number {
  const value = (globalThis as Record<string, unknown>)[KEY];
  return typeof value === "number" && value > 0 ? value : 0;
}

/** Mark one approval dialog open. Call the returned function once when it closes. */
export function openApprovalPrompt(): () => void {
  (globalThis as Record<string, unknown>)[KEY] = count() + 1;
  let open = true;
  return () => {
    if (!open) return;
    open = false;
    (globalThis as Record<string, unknown>)[KEY] = Math.max(0, count() - 1);
  };
}

export function approvalPromptOpen(): boolean {
  return count() > 0;
}
