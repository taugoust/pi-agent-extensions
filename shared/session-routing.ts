import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

import { transition, type Event, type State } from "./session-routing-machine.ts";
import type { RoutingProfile } from "./session-routing-machine.ts";
export type { RoutingProfile } from "./session-routing-machine.ts";
export interface RoutingContext {
  model?: { provider: string; id: string; api?: string };
  modelRegistry?: {
    find(provider: string, id: string): { provider: string; id: string; api?: string } | undefined;
  };
  sessionManager: { getSessionId(): string };
}
interface Registration {
  file: string;
  parent?: { file: string; owner: string };
  getProfile(): RoutingProfile | undefined;
  prepareRequest?(): Promise<RoutingProfile | undefined>;
}
interface Registry {
  owners: WeakMap<object, Registration>;
  listeners: WeakMap<object, Set<() => void>>;
  seen: WeakMap<object, RoutingProfile>;
  overrides?: WeakSet<object>;
}
const key = Symbol.for("pi-agent-extensions.session-routing.v1");
const globals = globalThis as unknown as Record<symbol, Registry | undefined>;
const registry = (globals[key] ??= {
  owners: new WeakMap(),
  listeners: new WeakMap(),
  seen: new WeakMap(),
});
registry.overrides ??= new WeakSet();

function sessionStep(ctx: RoutingContext, event: Event) {
  const manager = ctx.sessionManager;
  const state: State = {
    owner: registry.owners.get(manager),
    seen: registry.seen.get(manager),
    explicit: registry.overrides!.has(manager),
  };
  const result = transition(state, event);
  const next = result.state;
  if (next.owner) registry.owners.set(manager, next.owner as Registration);
  else registry.owners.delete(manager);
  if (next.seen) registry.seen.set(manager, next.seen);
  else registry.seen.delete(manager);
  if (next.explicit) registry.overrides!.add(manager);
  else registry.overrides!.delete(manager);
  return result;
}

/** Explicit local choice is distinct from inherited routing, including accountId=null. */
export function setSessionRoutingOverride(ctx: RoutingContext, explicit: boolean): void {
  sessionStep(ctx, { type: "override", explicit });
}

export function writeInheritedSessionRoutingProfile(
  file: string,
  ownerSessionId: string,
  environment: Record<string, string>,
  revision = 0,
): void {
  const parentFile = environment[SESSION_ROUTING_FILE_ENV],
    parentOwner = environment[SESSION_ROUTING_OWNER_ENV];
  const identity = transition(
    {},
    {
      type: "inherit",
      ownerSessionId,
      parentFile,
      parentOwner,
      revision,
    },
  ).decision.identity!;
  const parent = readSessionRoutingProfile(identity.file, identity.owner);
  // A branch restores its inheritance intent, never its old publication epoch.
  // Existing descendants may already have observed a later local override/clear.
  let exists = false;
  try {
    readPrivateRoutingDocument(file);
    exists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // Only an absent local descriptor is an initial publication. A broken existing
  // parent chain must not be mistaken for an absent local file and repaired.
  const previous = exists ? readSessionRoutingProfile(file, ownerSessionId) : undefined;
  const offset = transition(
    {},
    {
      type: "inheritOffset",
      ownerSessionId,
      parent,
      previous,
      revision,
    },
  ).decision.offset!;
  writePrivateRoutingDocument(file, {
    version: 1,
    kind: "inherit",
    ownerSessionId,
    parentFile,
    parentOwner,
    revision: offset,
  });
}

export function inheritedSessionRoutingEnvironment(
  env: Environment = process.env,
): Record<string, string> | undefined {
  const identity = inheritedIdentity(env);
  return identity
    ? { [SESSION_ROUTING_FILE_ENV]: identity.file, [SESSION_ROUTING_OWNER_ENV]: identity.owner }
    : undefined;
}
export const SESSION_ROUTING_FILE_ENV = "PI_SESSION_ROUTING_FILE";
export const SESSION_ROUTING_OWNER_ENV = "PI_SESSION_ROUTING_OWNER_SESSION";
const requestProfileKey = Symbol.for("pi-agent-extensions.session-routing.request.v1");

/** Symbols survive internal model copies but are never serialized to a provider or transcript. */
export function bindSessionModelRequest<T extends object>(model: T, profile: RoutingProfile): T {
  return { ...model, [requestProfileKey]: validateRoutingProfile(profile) };
}
export function getSessionModelRequestProfile(model: object): RoutingProfile | undefined {
  const value = (model as Record<symbol, unknown>)[requestProfileKey];
  return transition(
    {},
    {
      type: "requestReady",
      profile: value as RoutingProfile | undefined,
      registered: false,
    },
  ).decision.profile;
}
type Environment = Record<string, string | undefined>;
export function validateRoutingProfile(value: unknown, expectedOwner?: string): RoutingProfile {
  return transition({}, { type: "profile", value, expectedOwner }).decision.profile!;
}

function supervisedRoutingDirectory(env: Environment): string | undefined {
  const directory = env.PI_SUPERVISED_SESSION_DIR;
  if (!directory) return undefined;
  if (!isAbsolute(directory) || /[\r\n\0]/.test(directory))
    throw new Error("Supervised session routing needs an absolute private session directory");
  return join(directory, "state", "session-routing-v1");
}

export function routingProfilePath(
  agentDir: string,
  sessionId: string,
  env: Environment = process.env,
): string {
  transition({}, { type: "profilePath", absolute: isAbsolute(agentDir), sessionId });
  const directory =
    supervisedRoutingDirectory(env) ?? join(agentDir, "state", "session-routing-v1");
  return join(directory, `${createHash("sha256").update(sessionId).digest("hex")}.json`);
}

function writePrivateRoutingDocument(file: string, data: unknown): void {
  transition({}, { type: "documentPath", absolute: isAbsolute(file), writing: true });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export function writeSessionRoutingProfile(file: string, profile: RoutingProfile): void {
  writePrivateRoutingDocument(file, validateRoutingProfile(profile));
}

function readPrivateRoutingDocument(file: string): unknown {
  transition({}, { type: "documentPath", absolute: isAbsolute(file), writing: false });
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    transition(
      {},
      {
        type: "privateDocument",
        isFile: stat.isFile(),
        size: stat.size,
        uid: stat.uid,
        mode: stat.mode,
        currentUid: typeof process.getuid === "function" ? process.getuid() : undefined,
      },
    );
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

function readCurrentRoutingDocument(file: string, owner: string, env: Environment) {
  const directory = supervisedRoutingDirectory(env);
  const name = `${createHash("sha256").update(owner).digest("hex")}.json`;
  // Only an owning session's standard publication is relocatable. A frozen
  // per-launch account snapshot must never turn into the owner's current route.
  if (directory && basename(file) === name && basename(dirname(file)) === "session-routing-v1") {
    const current = join(directory, name);
    if (current !== file) {
      try {
        return { file: current, document: readPrivateRoutingDocument(current) };
      } catch (error) {
        // Missing current publication may still use the original descriptor.
        // Invalid ownership/mode/content never falls back to another identity.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  return { file, document: readPrivateRoutingDocument(file) };
}

export function readSessionRoutingProfile(
  file: string,
  expectedOwner: string,
  env: Environment = process.env,
): RoutingProfile {
  const seen = new Set<string>();
  const read = (path: string, owner: string): RoutingProfile => {
    const resolved = readCurrentRoutingDocument(path, owner, env);
    transition(
      {},
      { type: "chainVisit", owner, repeated: seen.has(resolved.file), depth: seen.size },
    );
    seen.add(resolved.file);
    const document = resolved.document as any;
    const decision = transition(
      {},
      {
        type: "descriptor",
        document,
        owner,
        parentAbsolute: typeof document?.parentFile === "string" && isAbsolute(document.parentFile),
      },
    ).decision;
    if (decision.profile) return decision.profile;
    const parent = read(decision.identity!.file, decision.identity!.owner);
    return transition(
      {},
      {
        type: "inheritProfile",
        parent,
        owner,
        offset: decision.offset!,
      },
    ).decision.profile!;
  };
  return read(file, expectedOwner);
}

function agentSHBindingPath(agentDir: string, requestId: string): string {
  transition({}, { type: "bindingPath", absolute: isAbsolute(agentDir), requestId });
  return join(
    agentDir,
    "state",
    "session-routing-v1",
    "requests",
    `${createHash("sha256").update(requestId).digest("hex")}.json`,
  );
}

/** AgentSH already forwards its request ID and shares the caller's agent dir.
 * Bind that existing channel privately, without new tool/wire fields or daemon changes. */
export function publishAgentSHRoutingBinding(
  agentDir: string,
  requestId: string,
  environment: Record<string, string>,
): void {
  const file = environment[SESSION_ROUTING_FILE_ENV],
    owner = environment[SESSION_ROUTING_OWNER_ENV];
  const identity = transition({}, { type: "publishBinding", file, owner }).decision.identity!;
  const profile = readSessionRoutingProfile(identity.file, identity.owner);
  const destination = agentSHBindingPath(agentDir, requestId);
  const result = transition({}, { type: "publishBinding", file, owner, profile });
  for (const effect of result.effects) {
    if (effect === "publish-binding")
      writePrivateRoutingDocument(destination, result.decision.descriptor);
  }
}

export function releaseAgentSHRoutingBinding(agentDir: string, requestId: string): void {
  try {
    for (const effect of transition({}, { type: "releaseBinding" }).effects) {
      if (effect === "release-binding") unlinkSync(agentSHBindingPath(agentDir, requestId));
    }
  } catch (error) {
    const result = transition(
      {},
      {
        type: "bindingReleased",
        errorCode: (error as NodeJS.ErrnoException).code ?? "unknown",
      },
    );
    for (const effect of result.effects) {
      if (effect === "warn-cleanup")
        process.stderr.write("[session-routing] Completed request binding cleanup failed\n");
    }
  }
}

function inheritedIdentity(env: Environment): { file: string; owner: string } | undefined {
  const file = env[SESSION_ROUTING_FILE_ENV],
    owner = env[SESSION_ROUTING_OWNER_ENV];
  const decision = transition(
    {},
    {
      type: "identity",
      file,
      owner,
      absolute: typeof file === "string" && isAbsolute(file),
      childId: env.AGENTSH_SUBAGENT_ID,
      requestId: env.AGENTSH_SUBAGENT_REQUEST_ID,
      agentDir: env.PI_CODING_AGENT_DIR,
    },
  ).decision;
  if (decision.source !== "binding") return decision.identity;
  const binding = readPrivateRoutingDocument(
    agentSHBindingPath(env.PI_CODING_AGENT_DIR!, env.AGENTSH_SUBAGENT_REQUEST_ID!),
  ) as any;
  return transition(
    {},
    {
      type: "bindingIdentity",
      binding,
      absolute: typeof binding?.file === "string" && isAbsolute(binding.file),
    },
  ).decision.identity;
}

export function isInheritedSessionRouting(
  ctx: RoutingContext,
  env: Environment = process.env,
): boolean {
  const identity = registry.owners.get(ctx.sessionManager)?.parent ?? inheritedIdentity(env);
  return sessionStep(ctx, {
    type: "inheritance",
    identity,
    sessionId: ctx.sessionManager.getSessionId(),
  }).decision.inherited!;
}

/** Bypasses the local registry so an inherited owner's callback cannot recurse. */
export function readInheritedSessionRoutingProfile(
  ctx: RoutingContext,
  env: Environment = process.env,
): RoutingProfile | undefined {
  const identity = registry.owners.get(ctx.sessionManager)?.parent ?? inheritedIdentity(env);
  const decision = sessionStep(ctx, {
    type: "profileSource",
    identity,
    sessionId: ctx.sessionManager.getSessionId(),
    bypassOwner: true,
  }).decision;
  if (decision.source === "none") return undefined;
  const profile = readSessionRoutingProfile(decision.identity!.file, decision.identity!.owner);
  return sessionStep(ctx, { type: "observe", profile }).decision.profile;
}

/** A registered owner's route. A changed descriptor blocks requests, but an inherit descriptor
 * follows its parent, so a newer parent revision is the current route, not a conflict (#909). */
export function currentOwnerRoutingProfile(
  ctx: RoutingContext,
  file: string,
  cached: RoutingProfile | undefined,
): RoutingProfile | undefined {
  if (!cached) return undefined;
  const current = readSessionRoutingProfile(file, ctx.sessionManager.getSessionId());
  if (
    current.ownerSessionId === cached.ownerSessionId &&
    current.providerId === cached.providerId &&
    current.accountId === cached.accountId &&
    current.revision === cached.revision
  )
    return cached;
  if ((readPrivateRoutingDocument(file) as any)?.kind === "inherit") {
    const inherited = readInheritedSessionRoutingProfile(ctx);
    if (inherited && inherited.revision >= cached.revision) return inherited;
  }
  throw new Error("Session routing descriptor changed or disappeared. Request blocked.");
}

export function registerSessionRouting(
  ctx: RoutingContext,
  registration: Registration,
): () => void {
  sessionStep(ctx, {
    type: "register",
    owner: registration,
    absolute: isAbsolute(registration.file),
  });
  return () => {
    sessionStep(ctx, { type: "dispose", owner: registration });
  };
}

export function getSessionRoutingProfile(
  ctx: RoutingContext,
  env: Environment = process.env,
): RoutingProfile | undefined {
  const owner = registry.owners.get(ctx.sessionManager);
  const source = sessionStep(ctx, {
    type: "profileSource",
    sessionId: ctx.sessionManager.getSessionId(),
    bypassOwner: false,
  }).decision.source;
  if (source === "owner") {
    return transition(
      {},
      {
        type: "requestReady",
        profile: owner!.getProfile(),
        registered: false,
      },
    ).decision.profile;
  }
  return readInheritedSessionRoutingProfile(ctx, env);
}

export async function prepareSessionRoutingRequest(
  ctx: RoutingContext,
): Promise<RoutingProfile | undefined> {
  const owner = registry.owners.get(ctx.sessionManager);
  const profile = owner?.prepareRequest
    ? await owner.prepareRequest()
    : getSessionRoutingProfile(ctx);
  return transition(
    {},
    {
      type: "requestReady",
      profile,
      registered: owner !== undefined,
    },
  ).decision.profile;
}

export function sessionRoutingEnvironment(
  ctx: RoutingContext,
  env: Environment = process.env,
): Record<string, string> {
  // Bind the immediate session, so future local overrides affect its subtree only.
  const local = registry.owners.get(ctx.sessionManager);
  const identity = sessionStep(ctx, {
    type: "environment",
    sessionId: ctx.sessionManager.getSessionId(),
    profile: local ? getSessionRoutingProfile(ctx, env) : undefined,
    identity: local ? undefined : inheritedIdentity(env),
  }).decision.identity;
  if (!identity) return {};
  readSessionRoutingProfile(identity.file, identity.owner);
  return {
    [SESSION_ROUTING_FILE_ENV]: identity.file,
    [SESSION_ROUTING_OWNER_ENV]: identity.owner,
  };
}

/** The provider of the session's selected physical model, if it has one. */
export function physicalSessionProvider(ctx: RoutingContext): string | undefined {
  return transition({}, { type: "physicalProvider", model: ctx.model }).decision.provider;
}

function requestProvider(
  ctx: RoutingContext,
  fallback?: string,
  snapshot?: RoutingProfile,
): string {
  const physical = physicalSessionProvider(ctx);
  return transition(
    {},
    {
      type: "provider",
      physical,
      snapshot,
      profile: physical || snapshot ? undefined : getSessionRoutingProfile(ctx),
      registered: registry.owners.has(ctx.sessionManager),
      fallback,
    },
  ).decision.provider!;
}

export function resolveSessionProvider(ctx: RoutingContext, fallbackProvider?: string): string {
  // The selected model decides the provider. The routing profile only picks an account.
  return requestProvider(ctx, fallbackProvider);
}

/** The session's selected physical model, if it has one. */
export function getConfiguredSessionModelReference(
  ctx: RoutingContext,
): { provider: string; id: string } | undefined {
  const provider = physicalSessionProvider(ctx);
  return provider ? { provider, id: ctx.model!.id } : undefined;
}

export function resolveSessionPhysicalModelReference(
  ctx: RoutingContext,
  snapshot?: RoutingProfile,
): { provider: string; id: string } {
  const reference = getConfiguredSessionModelReference(ctx);
  transition({}, { type: "physicalReference", reference });
  const provider = requestProvider(ctx, reference!.provider, snapshot);
  return { provider, id: reference!.id };
}

export function resolveSessionModelSelector(
  ctx: RoutingContext,
  selector: string,
  snapshot?: RoutingProfile,
): string {
  const { model, legacyProvider } = transition({}, { type: "selector", selector }).decision;
  const provider = requestProvider(ctx, legacyProvider, snapshot);
  return `${provider}/${model}`;
}

export function onSessionRoutingChanged(ctx: RoutingContext, callback: () => void): () => void {
  let listeners = registry.listeners.get(ctx.sessionManager);
  if (!listeners) registry.listeners.set(ctx.sessionManager, (listeners = new Set()));
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

export function notifySessionRoutingChanged(ctx: RoutingContext): void {
  for (const callback of [...(registry.listeners.get(ctx.sessionManager) ?? [])]) callback();
}

// Optional in-process extension contract, not a client/wire API. Separately
// packaged integrations can use the same routing boundary without importing
// another package's filesystem layout or handling any credentials themselves.
(globalThis as unknown as Record<string, unknown>).__paeSessionRoutingV1 = Object.freeze({
  protocol: 1,
  prepareRequest: prepareSessionRoutingRequest,
  physicalModelReference: resolveSessionPhysicalModelReference,
  bindModelRequest: bindSessionModelRequest,
});
