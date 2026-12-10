import { Type } from "@sinclair/typebox";

export function subagentBackgroundLaunchAvailable(platform = process.platform): boolean {
  return platform === "linux";
}

export function subagentBackgroundParameter(platform = process.platform) {
  if (!subagentBackgroundLaunchAvailable(platform)) return {};
  return {
    background: Type.Optional(
      Type.Boolean({
        description:
          "Linux launch only (omit operation): return immediately and continue a " +
          "task/tasks/chain request in the background. Not accepted by resume. " +
          "Execution placement follows the retained backend, not a new launch option.",
      }),
    ),
  };
}

export function subagentJobToolEnabled(
  platform: string,
  brokerAvailable: boolean,
  requestedTools?: string[],
): boolean {
  return (
    subagentBackgroundLaunchAvailable(platform) &&
    brokerAvailable &&
    (!requestedTools || requestedTools.includes("background_job"))
  );
}
