import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  getConfiguredSessionModelReference,
  isInheritedSessionRouting,
  prepareSessionRoutingRequest,
} from "../shared/session-routing.ts";

/** Native provider stream gates route requests; never replace the session's role identity. */
export async function installSessionFollower(
  _pi: ExtensionAPI,
  ctx: ExtensionContext,
): Promise<() => void> {
  if (!isInheritedSessionRouting(ctx)) return () => {};
  if (!ctx.model || ctx.model.api === "pi-virtual")
    throw new Error(
      "Inherited worker requires a native physical role model. No fallback is allowed",
    );
  const profile = await prepareSessionRoutingRequest(ctx);
  // The selected model decides the provider. The parent's account only applies on its own
  // provider, so a worker model on another provider keeps its model (#1374).
  const role = getConfiguredSessionModelReference(ctx);
  if (profile && role && role.provider !== profile.providerId) return () => {};
  const physical = profile && ctx.modelRegistry.find(profile.providerId, ctx.model.id);
  if (!physical || physical.api === "pi-virtual")
    throw new Error("Inherited physical role model is unavailable. Request blocked");
  return () => {};
}
