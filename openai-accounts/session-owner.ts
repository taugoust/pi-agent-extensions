import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RoutingProfile } from "../shared/session-routing.ts";
import type { AccountProviderId } from "./oauth.ts";
import type { EnsureActiveProviderAuthResult, RuntimeAuthCoordinator } from "./runtime-auth.ts";
import type { ProviderAccountSelections } from "./session-selection.ts";

export type SessionEntryWriter = {
  appendCustomEntry(customType: string, data?: unknown): string;
};
export type SessionSelectionOwner = {
  context: ExtensionContext;
  sessionManager: ExtensionContext["sessionManager"] & SessionEntryWriter;
  sessionId: string;
  switchReserved: number;
  openAIRequestCount: number;
  selections: ProviderAccountSelections;
  selectionRevisions: Map<AccountProviderId, number>;
  activationRequests: Map<AccountProviderId, number>;
  error?: string;
  controller: AbortController;
  signal: AbortSignal;
  ready: Promise<void>;
  coordinators: Map<AccountProviderId, RuntimeAuthCoordinator>;
  results: Map<AccountProviderId, EnsureActiveProviderAuthResult>;
  appliedIdentities: Map<AccountProviderId, string>;
  abortProviders: Set<AccountProviderId>;
  syncTasks: Map<AccountProviderId, Promise<EnsureActiveProviderAuthResult>>;
  pendingSyncTasks: Map<AccountProviderId, Promise<EnsureActiveProviderAuthResult>>;
  startupTask: Promise<void>;
  startupTasks: Map<AccountProviderId, Promise<EnsureActiveProviderAuthResult>>;
  startupCompletedProviders: Set<AccountProviderId>;
  routingProfile?: RoutingProfile;
  routingRevisionFloor?: number;
  parentRouting?: Record<string, string>;
  routingProviderId?: string;
  routingPublicationFailed?: boolean;
  disposeFollower?: () => void;
  unregisterRouting?: () => void;
  routingFile: string;
};
export type SyncProvider = (
  providerId: AccountProviderId,
  ctx: ExtensionContext,
  owner: SessionSelectionOwner,
  ownerSignal?: AbortSignal,
  model?: ExtensionContext["model"],
) => Promise<EnsureActiveProviderAuthResult>;
export type PersistSelection = (
  owner: SessionSelectionOwner,
  providerId: AccountProviderId,
  accountName: string | null,
  isCurrent: () => boolean,
) => boolean;
