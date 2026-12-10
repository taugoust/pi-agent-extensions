import { isAbsolute, join } from "node:path";
import {
  readSessionRoutingProfile,
  SESSION_ROUTING_FILE_ENV,
  SESSION_ROUTING_OWNER_ENV,
  type RoutingProfile,
} from "../shared/session-routing.ts";

export type PiAutoRoutingEnvironment = Record<string, string | undefined>;

export type PiAutoAccountStore = {
  readProviderAsync(providerId: string): Promise<{ accounts: Record<string, unknown> }>;
};

export type PiAutoAccountRoutingDependencies = {
  loadStore?: (filePath: string) => Promise<PiAutoAccountStore>;
};

/** Validate host routing using the authoritative store in the original agent directory. */
export async function preflightPiAutoHostAccountRoute(
  env: PiAutoRoutingEnvironment,
  originalAgentDir: string | undefined,
  dependencies: PiAutoAccountRoutingDependencies = {},
): Promise<RoutingProfile | undefined> {
  const file = env[SESSION_ROUTING_FILE_ENV];
  const owner = env[SESSION_ROUTING_OWNER_ENV];
  if (file === undefined && owner === undefined) return undefined;
  if (!file || !owner) throw new Error("Incomplete inherited account routing; request blocked.");
  if (!originalAgentDir || !isAbsolute(originalAgentDir))
    throw new Error("Original host account directory is unavailable; request blocked.");

  const accountFile = join(originalAgentDir, "pi-accounts.json");
  const store = dependencies.loadStore
    ? await dependencies.loadStore(accountFile)
    : await loadOriginalAccountStore(accountFile);
  return preflightPiAutoAccountRoute(env, store);
}

async function loadOriginalAccountStore(filePath: string): Promise<PiAutoAccountStore> {
  const [{ AccountStore }, { FileAccountStorageBackend }] = await Promise.all([
    import("../openai-accounts/account-store.ts"),
    import("../openai-accounts/storage.ts"),
  ]);
  return new AccountStore(new FileAccountStorageBackend(filePath));
}

/** Validate inherited host routing against its original account store before delegated work. */
export async function preflightPiAutoAccountRoute(
  env: PiAutoRoutingEnvironment,
  store: PiAutoAccountStore,
): Promise<RoutingProfile | undefined> {
  const file = env[SESSION_ROUTING_FILE_ENV];
  const owner = env[SESSION_ROUTING_OWNER_ENV];
  if (file === undefined && owner === undefined) return undefined;
  if (!file || !owner) throw new Error("Incomplete inherited account routing; request blocked.");

  const profile = readSessionRoutingProfile(file, owner);
  if (profile.accountId === null) return profile;
  if (profile.providerId !== "openai-codex")
    throw new Error("Inherited account provider is unsupported; request blocked.");

  let state: { accounts: Record<string, unknown> };
  try {
    state = await store.readProviderAsync(profile.providerId);
  } catch {
    throw new Error("Inherited account store is unavailable; request blocked.");
  }
  if (!Object.hasOwn(state.accounts, profile.accountId))
    throw new Error("Inherited account is unavailable; request blocked.");
  return profile;
}
