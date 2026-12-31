export const launchModeDisposition = (mode: string | undefined) =>
  mode === "agentsh-child" ? "full" : mode === "guard-only" ? "guard-only" : "native";
