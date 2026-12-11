import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isAbsolute } from "node:path";
import {
  SESSION_ROUTING_FILE_ENV,
  SESSION_ROUTING_OWNER_ENV,
  type RoutingProfile,
} from "../shared/session-routing.ts";
import { preflightPiAutoAccountRoute } from "./pi-auto-account-routing.ts";

export const PI_AUTO_HOST_ACCOUNT_STORE_FILE_ENV = "PI_AUTO_HOST_ACCOUNT_STORE_FILE";
const registryKey = Symbol.for("pi-agent-extensions.pi-auto-host-account-enforcement.v1");
type HostRegistry = {
  installedHosts: WeakMap<object, Promise<RoutingProfile | undefined>>;
  failedHostStartupHandlers: WeakSet<object>;
};
const globals = globalThis as unknown as Record<symbol, HostRegistry | undefined>;
const hostRegistry = (globals[registryKey] ??= {
  installedHosts: new WeakMap(),
  failedHostStartupHandlers: new WeakSet(),
});
const { installedHosts, failedHostStartupHandlers } = hostRegistry;

/** Fail closed without leaving the RPC host alive when route preflight fails. */
export function registerPiAutoHostAccountStartupFailure(pi: ExtensionAPI): void {
  if (failedHostStartupHandlers.has(pi as object)) return;
  failedHostStartupHandlers.add(pi as object);
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.hasUI)
      ctx.ui.notify("Inherited account routing is unavailable; request blocked.", "error");
    process.exitCode = 1;
    ctx.shutdown();
  });
}

type AccountModuleLoader = () => Promise<{
  store: { readProviderAsync(providerId: string): Promise<{ accounts: Record<string, unknown> }> };
  accountsExtension(
    pi: ExtensionAPI,
    dependencies: {
      store: unknown;
      routingEnvironment: {
        PI_SESSION_ROUTING_FILE: string;
        PI_SESSION_ROUTING_OWNER_SESSION: string;
      };
    },
  ): void;
}>;

/** Install inherited-account enforcement against the original host store only. */
export function installPiAutoHostAccountEnforcement(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  loadModules?: AccountModuleLoader,
): Promise<RoutingProfile | undefined> {
  const existing = installedHosts.get(pi as object);
  if (existing) {
    clearHostRoutingEnvironment(env);
    return existing;
  }
  const installation = installPiAutoHostAccountEnforcementOnce(pi, env, loadModules);
  installedHosts.set(pi as object, installation);
  return installation;
}

async function installPiAutoHostAccountEnforcementOnce(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  loadModules: AccountModuleLoader = async () => {
    const [{ AccountStore }, { FileAccountStorageBackend }, accounts] = await Promise.all([
      import("../openai-accounts/account-store.ts"),
      import("../openai-accounts/storage.ts"),
      import("../openai-accounts/accounts.ts"),
    ]);
    const file = env[PI_AUTO_HOST_ACCOUNT_STORE_FILE_ENV];
    if (!file || !isAbsolute(file))
      throw new Error("Original host account store path is unavailable; request blocked.");
    return {
      store: new AccountStore(new FileAccountStorageBackend(file)),
      accountsExtension: accounts.default,
    };
  },
): Promise<RoutingProfile | undefined> {
  const file = env[SESSION_ROUTING_FILE_ENV];
  const owner = env[SESSION_ROUTING_OWNER_ENV];
  try {
    if (file === undefined && owner === undefined) return undefined;
    if (!file || !owner) throw new Error("Incomplete inherited account routing; request blocked.");
    const modules = await loadModules();
    const profile = await preflightPiAutoAccountRoute(env, modules.store);
    if (!profile) throw new Error("Inherited account routing is unavailable; request blocked.");
    modules.accountsExtension(pi, {
      store: modules.store,
      routingEnvironment: {
        [SESSION_ROUTING_FILE_ENV]: file,
        [SESSION_ROUTING_OWNER_ENV]: owner,
      },
    });
    return profile;
  } finally {
    clearHostRoutingEnvironment(env);
  }
}

function clearHostRoutingEnvironment(env: NodeJS.ProcessEnv): void {
  delete env[PI_AUTO_HOST_ACCOUNT_STORE_FILE_ENV];
  delete env[SESSION_ROUTING_FILE_ENV];
  delete env[SESSION_ROUTING_OWNER_ENV];
}
