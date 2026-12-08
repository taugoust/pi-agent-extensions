/** Routing decisions. Filesystem, environment and service facts come from the shell. */
export interface RoutingProfile {
  version: 1;
  ownerSessionId: string;
  providerId: string;
  accountId: string | null;
  revision: number;
}
export interface Identity {
  file: string;
  owner: string;
}
export interface Owner {
  file: string;
  parent?: Identity;
}
export interface Selection {
  providerId: string;
  accountId: string | null;
}
export interface State {
  owner?: Owner;
  explicit?: boolean;
  seen?: RoutingProfile;
  service?: { sessionId: string; serviceEpoch: string; context: object };
  entry?: unknown;
  revision?: number;
}
export type Event =
  | { type: "register"; owner: Owner; absolute: boolean }
  | { type: "dispose"; owner: Owner }
  | { type: "override"; explicit: boolean }
  | { type: "observe"; profile: RoutingProfile }
  | { type: "inheritance"; identity?: Identity; sessionId: string }
  | { type: "profileSource"; identity?: Identity; sessionId: string; bypassOwner: boolean }
  | { type: "profile"; value: unknown; expectedOwner?: string }
  | { type: "profilePath"; absolute: boolean; sessionId: string }
  | { type: "documentPath"; absolute: boolean; writing: boolean }
  | {
      type: "privateDocument";
      isFile: boolean;
      size: number;
      uid: number;
      mode: number;
      currentUid?: number;
    }
  | { type: "requestReady"; profile?: RoutingProfile; registered: boolean }
  | {
      type: "inherit";
      ownerSessionId: string;
      parentFile?: string;
      parentOwner?: string;
      revision: number;
    }
  | {
      type: "inheritOffset";
      ownerSessionId: string;
      parent: RoutingProfile;
      previous?: RoutingProfile;
      revision: number;
    }
  | { type: "chainVisit"; owner: string; repeated: boolean; depth: number }
  | { type: "descriptor"; document: any; owner: string; parentAbsolute: boolean }
  | { type: "inheritProfile"; parent: RoutingProfile; owner: string; offset: number }
  | {
      type: "identity";
      file?: string;
      owner?: string;
      absolute: boolean;
      childId?: string;
      requestId?: string;
      agentDir?: string;
    }
  | { type: "bindingIdentity"; binding: any; absolute: boolean }
  | { type: "bindingPath"; absolute: boolean; requestId: string }
  | { type: "publishBinding"; file?: string; owner?: string; profile?: RoutingProfile }
  | { type: "releaseBinding" }
  | { type: "bindingReleased"; errorCode?: string }
  | { type: "environment"; identity?: Identity; sessionId: string; profile?: RoutingProfile }
  | { type: "physicalProvider"; model?: { provider: string; api?: string } }
  | {
      type: "provider";
      physical?: string;
      snapshot?: RoutingProfile;
      profile?: RoutingProfile;
      registered: boolean;
      fallback?: string;
    }
  | { type: "selector"; selector: string }
  | { type: "physicalReference"; reference?: { provider: string; id: string } }
  | { type: "selection"; value: unknown; version?: number; present: boolean }
  | {
      type: "childRoute";
      selection: Selection | null;
      model?: string;
      sessionProvider?: string;
    }
  | { type: "requestRoute"; selection: Selection | null; models: readonly (string | undefined)[] }
  | {
      type: "knownSelection";
      catalog: readonly { provider: string; api?: string }[];
      selection: Selection;
    }
  | {
      type: "knownAccount";
      available: boolean;
      accountId: string | null;
      accounts: readonly { id: string }[];
    }
  | { type: "serviceStart"; sessionId: string; serviceEpoch: string; context: object }
  | { type: "serviceStop"; active: boolean }
  | {
      type: "serviceAccess";
      active: boolean;
      liveSessionId?: string;
      sessionId: string;
      context?: object;
      expectedEpoch?: string;
      expectedRevision?: number;
    }
  | { type: "branch"; entry: unknown };

export interface Decision {
  profile?: RoutingProfile;
  identity?: Identity;
  inherited?: boolean;
  source?: "owner" | "local" | "parent" | "none" | "binding";
  offset?: number;
  descriptor?: unknown;
  provider?: string;
  model?: string;
  legacyProvider?: string;
  selection?: Selection | null;
  route?: "selection" | "session" | "default" | "child" | "probe";
}
export type Effect = "publish-binding" | "release-binding" | "warn-cleanup" | "remove-service";
export type Result =
  | { accepted: true; state: State; decision: Decision; effects: Effect[] }
  | { accepted: false; state: State; error: string };

const virtualProviders = new Set(["session-follow", "unknown"]);
function profile(value: unknown, expectedOwner?: string): RoutingProfile {
  const p = value as Partial<RoutingProfile> | null;
  if (
    !p ||
    typeof p !== "object" ||
    Array.isArray(p) ||
    p.version !== 1 ||
    typeof p.ownerSessionId !== "string" ||
    !p.ownerSessionId ||
    p.ownerSessionId.length > 512 ||
    (expectedOwner !== undefined && p.ownerSessionId !== expectedOwner) ||
    typeof p.providerId !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(p.providerId) ||
    virtualProviders.has(p.providerId) ||
    !(
      p.accountId === null ||
      (typeof p.accountId === "string" &&
        p.accountId.length > 0 &&
        p.accountId.length <= 256 &&
        !/[\x00-\x1f]/.test(p.accountId))
    ) ||
    !Number.isSafeInteger(p.revision) ||
    p.revision! < 0
  )
    throw new Error(
      "Invalid or mismatched session routing profile. No provider/account fallback is allowed",
    );
  return {
    version: 1,
    ownerSessionId: p.ownerSessionId,
    providerId: p.providerId,
    accountId: p.accountId,
    revision: p.revision!,
  };
}

export function step(state: State, event: Event): Result {
  const accept = (decision: Decision = {}, next = state, effects: Effect[] = []): Result => ({
    accepted: true,
    state: next,
    decision,
    effects,
  });
  const reject = (error: string): Result => ({ accepted: false, state, error });
  try {
    switch (event.type) {
      case "register":
        return event.absolute
          ? accept({}, { ...state, owner: event.owner })
          : reject("Session routing registration requires an absolute descriptor path");
      case "dispose":
        return accept({}, state.owner === event.owner ? { ...state, owner: undefined } : state);
      case "override":
        return accept({}, { ...state, explicit: event.explicit });
      case "observe": {
        const previous = state.seen;
        const next = event.profile;
        if (
          previous?.ownerSessionId === next.ownerSessionId &&
          (next.revision < previous.revision ||
            (next.revision === previous.revision &&
              (next.providerId !== previous.providerId || next.accountId !== previous.accountId)))
        )
          return reject(
            "Session routing revision regressed or changed without a new revision. " +
              "Refusing fallback",
          );
        return accept({ profile: next }, { ...state, seen: next });
      }
      case "inheritance": {
        const identity = state.owner?.parent ?? event.identity;
        return accept({ inherited: identity !== undefined && identity.owner !== event.sessionId });
      }
      case "profileSource": {
        if (state.owner && !event.bypassOwner) return accept({ source: "owner" });
        const identity = state.owner?.parent ?? event.identity;
        if (!identity || identity.owner === event.sessionId || state.explicit)
          return accept({ source: "none" });
        return accept({
          source: state.owner ? "local" : "parent",
          identity: state.owner ? { file: state.owner.file, owner: event.sessionId } : identity,
        });
      }
      case "profile":
        return accept({ profile: profile(event.value, event.expectedOwner) });
      case "profilePath":
        return event.absolute && event.sessionId
          ? accept()
          : reject("Session routing requires an absolute agent directory and session identity");
      case "documentPath":
        return event.absolute
          ? accept()
          : reject(
              event.writing
                ? "Session routing descriptor must use an absolute path"
                : "Invalid inherited session routing path",
            );
      case "privateDocument":
        return !event.isFile ||
          event.size > 16_384 ||
          (event.currentUid !== undefined &&
            (event.uid !== event.currentUid || (event.mode & 0o077) !== 0))
          ? reject("Session routing descriptor must be a private owner-controlled file")
          : accept();
      case "requestReady":
        if (event.registered && event.profile === undefined)
          return reject(
            "Session routing is not ready or failed. " +
              "Request blocked without provider/account fallback",
          );
        return accept({
          profile: event.profile === undefined ? undefined : profile(event.profile),
        });
      case "inherit":
        if (
          !event.ownerSessionId ||
          !event.parentFile ||
          !event.parentOwner ||
          event.parentOwner === event.ownerSessionId ||
          !Number.isSafeInteger(event.revision) ||
          event.revision < 0
        )
          return reject("Invalid parent session routing binding");
        return accept({ identity: { file: event.parentFile, owner: event.parentOwner } });
      case "inheritOffset": {
        const offset = Math.max(
          event.revision,
          event.previous ? event.previous.revision - event.parent.revision + 1 : 0,
        );
        const next = profile({
          ...event.parent,
          ownerSessionId: event.ownerSessionId,
          revision: event.parent.revision + offset,
        });
        return accept({ offset, profile: next });
      }
      case "chainVisit":
        return !event.owner || event.repeated || event.depth >= 32
          ? reject("Invalid or cyclic inherited session routing chain")
          : accept();
      case "descriptor": {
        const d = event.document;
        if (d?.kind !== "inherit") return accept({ profile: profile(d, event.owner) });
        if (
          d.version !== 1 ||
          d.ownerSessionId !== event.owner ||
          typeof d.parentFile !== "string" ||
          !event.parentAbsolute ||
          typeof d.parentOwner !== "string" ||
          !d.parentOwner ||
          !Number.isSafeInteger(d.revision) ||
          d.revision < 0
        )
          return reject("Invalid inherited session routing descriptor");
        return accept({
          identity: { file: d.parentFile, owner: d.parentOwner },
          offset: d.revision,
        });
      }
      case "inheritProfile":
        return accept({
          profile: profile({
            ...event.parent,
            ownerSessionId: event.owner,
            revision: event.parent.revision + event.offset,
          }),
        });
      case "identity":
        if (event.file === undefined && event.owner === undefined) {
          if (!event.childId || !event.requestId?.startsWith("pi-route-"))
            return accept({ source: "none" });
          if (!event.agentDir)
            return reject("Bound AgentSH helper has no shared agent directory. Refusing fallback");
          return accept({ source: "binding" });
        }
        if (!event.file || !event.absolute || !event.owner)
          return reject("Incomplete inherited session routing identity. Refusing fallback");
        return accept({ identity: { file: event.file, owner: event.owner } });
      case "bindingIdentity": {
        const b = event.binding;
        if (
          !b ||
          b.version !== 1 ||
          typeof b.ownerSessionId !== "string" ||
          !b.ownerSessionId ||
          typeof b.file !== "string" ||
          !event.absolute
        )
          return reject("Invalid AgentSH owning-session binding");
        return accept({ identity: { file: b.file, owner: b.ownerSessionId } });
      }
      case "bindingPath":
        return event.absolute &&
          /^pi-route-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
            event.requestId,
          )
          ? accept()
          : reject("Invalid private AgentSH routing request identity");
      case "publishBinding":
        if (!event.file || !event.owner)
          return reject("Missing owning session binding for AgentSH delegation");
        // First request the authoritative read. Only its successful result admits publication.
        if (!event.profile) return accept({ identity: { file: event.file, owner: event.owner } });
        profile(event.profile, event.owner);
        return accept(
          { descriptor: { version: 1, ownerSessionId: event.owner, file: event.file } },
          state,
          ["publish-binding"],
        );
      case "releaseBinding":
        return accept({}, state, ["release-binding"]);
      case "bindingReleased":
        return accept(
          {},
          state,
          event.errorCode !== undefined && event.errorCode !== "ENOENT" ? ["warn-cleanup"] : [],
        );
      case "environment": {
        if (state.owner) {
          if (!event.profile)
            return reject("Session routing is not ready. Refusing an unbound helper launch");
          return accept({ identity: { file: state.owner.file, owner: event.sessionId } });
        }
        return accept({
          identity: event.identity?.owner !== event.sessionId ? event.identity : undefined,
        });
      }
      case "physicalProvider":
        return accept({
          provider:
            event.model &&
            event.model.api !== "pi-virtual" &&
            !virtualProviders.has(event.model.provider)
              ? event.model.provider
              : undefined,
        });
      case "provider":
        if (event.physical) return accept({ provider: event.physical });
        if (event.snapshot) return accept({ provider: profile(event.snapshot).providerId });
        if (event.registered && !event.profile)
          return reject("Session routing is unavailable. Refusing provider fallback");
        if (event.profile) return accept({ provider: event.profile.providerId });
        if (event.fallback && !virtualProviders.has(event.fallback))
          return accept({ provider: event.fallback });
        return reject(
          "No effective physical session provider. " +
            "Select a provider/model before starting helper work",
        );
      case "selector": {
        if (typeof event.selector !== "string" || !event.selector || /\s/.test(event.selector))
          return reject("Invalid helper model selector");
        const slash = event.selector.indexOf("/");
        const model = slash > 0 ? event.selector.slice(slash + 1) : event.selector;
        if (!model) return reject("Helper model ID is required");
        return accept({
          model,
          legacyProvider: slash > 0 ? event.selector.slice(0, slash) : undefined,
        });
      }
      case "physicalReference":
        return event.reference
          ? accept()
          : reject(
              "The selected virtual model has no physical session role. Refusing helper fallback",
            );
      case "selection": {
        if (!event.present) return accept({ selection: null });
        if (event.version !== 1) return reject("invalid-subagent-routing-state");
        if (event.value === null) return accept({ selection: null });
        const p = profile({
          ...(event.value as Selection),
          version: 1,
          ownerSessionId: "subagents",
          revision: 0,
        });
        if (p.accountId !== null && p.providerId !== "openai-codex")
          return reject("unsupported-account-provider");
        return accept({ selection: { providerId: p.providerId, accountId: p.accountId } });
      }
      case "childRoute": {
        const slash = event.model?.indexOf("/") ?? -1;
        const provider = slash > 0 ? event.model!.slice(0, slash) : undefined;
        if (event.selection && provider === event.selection.providerId)
          return accept({ route: "selection" });
        if (provider && !("sessionProvider" in event)) return accept({ route: "probe" });
        return accept({
          route:
            provider && event.sessionProvider !== undefined && event.sessionProvider !== provider
              ? "default"
              : "session",
        });
      }
      case "requestRoute": {
        if (!event.selection || event.models.length === 0) return accept({ route: "session" });
        const providers = new Set(event.models.map((model) => model?.split("/")[0]));
        if (providers.has(event.selection.providerId) && providers.size > 1)
          return reject(
            "Split this AgentSH launch by provider to preserve subagent account routing",
          );
        return accept({ route: providers.size > 1 ? "session" : "child" });
      }
      case "knownSelection":
        return event.catalog.some(
          (model) => model.provider === event.selection.providerId && model.api !== "pi-virtual",
        )
          ? accept({ route: event.selection.accountId === null ? "default" : "selection" })
          : reject("unknown-provider");
      case "knownAccount":
        if (!event.available) return reject("account-controls-unavailable");
        return event.accounts.some((account) => account.id === event.accountId)
          ? accept()
          : reject("unknown-account");
      case "serviceStart":
        return accept(
          {},
          {
            ...state,
            service: {
              sessionId: event.sessionId,
              serviceEpoch: event.serviceEpoch,
              context: event.context,
            },
            entry: undefined,
            revision: (state.revision ?? 0) + 1,
          },
        );
      case "serviceStop":
        return accept({}, { ...state, service: undefined }, event.active ? ["remove-service"] : []);
      case "serviceAccess": {
        if (!event.active) return reject("stale-service");
        const service = state.service;
        if (
          !service ||
          event.liveSessionId !== event.sessionId ||
          service.sessionId !== event.sessionId ||
          (event.context !== undefined && event.context !== service.context)
        )
          return reject("stale-session");
        if ("expectedEpoch" in event && event.expectedEpoch !== service.serviceEpoch)
          return reject("stale-service");
        if ("expectedRevision" in event && event.expectedRevision !== state.revision)
          return reject("stale-selection");
        return accept();
      }
      case "branch":
        return accept(
          {},
          state.entry === event.entry
            ? state
            : { ...state, entry: event.entry, revision: (state.revision ?? 0) + 1 },
        );
    }
  } catch (error) {
    return reject((error as Error).message);
  }
}

/** Exception adapter for the synchronous shell API. step always returns rejection. */
export function transition(state: State, event: Event): Extract<Result, { accepted: true }> {
  const result = step(state, event);
  if (!result.accepted) throw new Error(result.error);
  return result;
}
