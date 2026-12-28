import { Type, type TSchema } from "@sinclair/typebox";

export function subagentBackgroundLaunchAvailable(platform: string = process.platform): boolean {
  return platform === "linux";
}

export function subagentBackgroundParameter(
  platform: string = process.platform,
): Record<string, TSchema> {
  if (!subagentBackgroundLaunchAvailable(platform)) return {};
  return {
    background: Type.Optional(
      Type.Boolean({
        description:
          "AgentSH launch only (omit operation). Return immediately and continue a " +
          "task/tasks/chain request in the background. Not accepted by resume.",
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
