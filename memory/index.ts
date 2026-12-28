import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  applyExtracted,
  buildConsolidationPrompt,
  buildTriagePrompt,
  parseConsolidationResponse,
  parseHumanTriageResponse,
  parseTriageResponse,
  type TriageAction,
} from "./consolidator.ts";
import { buildContextBlock, projectSlug, recalledInContext } from "./injector.ts";
import { MemoryStore } from "./store.ts";
import { openLocalDatabase, stateDatabasePath } from "./storage.ts";

// A tier follows the session's provider, so a claude-bridge session learns with Claude.
const DEFAULT_MODEL = "cheap";
const MAX_INPUT_COUNT = 20;
const MAX_INPUT_CHARS = 2000;
const MODEL_TIMEOUT_MS = 45_000;
export const AUTO_LEARN_MIN_INPUTS = 10;
export const TRIAGE_THRESHOLD = 40;
export const TRIAGE_TIMEOUT_MS = 45_000;
export const MEMORY_EXPIRY_DAYS = 14;
export const AUTO_LEARN_IDLE_MS = 30_000;
export const MAINTENANCE_IDLE_MS = 30_000;
export const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const MEMORY_STATUS_KEY = "memory";

type MemorySettings = {
  enabled: boolean;
  autoLearn: boolean;
  consolidationModel: string;
  lessonInjection: "all" | "selective";
};
type InputEvent = { text?: string; source?: string };
type StartEvent = { prompt?: string; messageType?: string };
type ConfirmedInput = { id: number; text: string };
type RuntimeDependencies = {
  readSettings: typeof readMemorySettings;
  openDatabase: (path: string) => Promise<MemoryStore>;
};

function isTruthy(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "0";
}

export function hasWorkerIdentity(env = process.env): boolean {
  return [
    "PI_SUBAGENT_ID",
    "PI_SUBAGENT_NAME",
    "PI_SUBAGENT_ROLE",
    "PI_SUBAGENT_GUIDANCE_V1",
    "PI_HARNESS_CHILD_ID",
    "PI_HARNESS_TASK_ID",
    "PI_HARNESS_GROUP_ID",
    "PI_DEDICATED_GOAL_CHILD",
    "PI_DEDICATED_GOAL_BINDING",
    "PI_TUI_WORKER_ID",
    "PI_TUI_WORKER_MANIFEST",
    "PI_TUI_WORKER_SESSION_ID",
    "PI_TUI_WORKER_TASK_ID",
  ].some((key) => isTruthy(env[key]));
}

export function isMainInteractiveContext(ctx: any, env = process.env): boolean {
  return ctx?.mode === "tui" && ctx?.hasUI === true && !hasWorkerIdentity(env);
}

export async function readMemorySettings(
  agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
): Promise<MemorySettings> {
  let defaults: Record<string, unknown> = {};
  let preferences: Record<string, unknown> = {};
  try {
    const loader = await import("../shared/extension-defaults.ts");
    defaults = loader.readExtensionDefaults("memory", agentDir);
    preferences = loader.readPreferenceDocument(join(agentDir, "memory.json"));
    const merged = loader.mergeExtensionSettings(defaults, preferences);
    return {
      enabled: merged.enabled !== false,
      autoLearn: merged.autoLearn !== false,
      consolidationModel:
        typeof merged.consolidationModel === "string" ? merged.consolidationModel : DEFAULT_MODEL,
      lessonInjection: merged.lessonInjection === "all" ? "all" : "selective",
    };
  } catch (error) {
    throw new Error(`Could not load managed memory settings: ${String(error)}`);
  }
}

function parseModel(model: string): { provider: string; id: string } | undefined {
  const separator = model.indexOf("/");
  if (separator < 1 || separator === model.length - 1) return undefined;
  return { provider: model.slice(0, separator), id: model.slice(separator + 1) };
}

/** A tier such as `cheap` names that tier's model on the session's provider. */
async function consolidationSelector(ctx: any, configured: string): Promise<string> {
  if (parseModel(configured)) return configured;
  const tiers = await import("../shared/model-tiers.ts");
  const parsed = tiers.parseModelSelector(configured);
  if (!parsed.tier) return configured;
  const resolved = tiers.resolveSessionTierSelector(ctx, `${parsed.tier}`);
  return resolved.replace(/:[a-z]+$/, "");
}

function notify(ctx: any, text: string, level: "info" | "warning" | "error" = "info"): void {
  if (ctx?.hasUI) ctx.ui.notify(text, level);
}

function raceWithAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("Memory operation cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

function getEligibleStore(store: MemoryStore | undefined, ctx: any): MemoryStore | undefined {
  return isMainInteractiveContext(ctx) ? store : undefined;
}

function registerSearchTool(
  pi: ExtensionAPI,
  getStore: (ctx: any) => MemoryStore | undefined,
): void {
  pi.registerTool({
    name: "memory_search",
    label: "Memory Search",
    description: "Search accepted, human-approved memory facts and lessons.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
    async execute(_id, params, _signal, _update, ctx) {
      const store = getStore(ctx);
      if (!store)
        return {
          content: [{ type: "text", text: "Memory is unavailable in this runtime." }],
          details: {},
        };
      const query = (params as { query: string }).query.slice(0, MAX_INPUT_CHARS);
      const facts = store.searchAcceptedSemantic(query);
      const lessons = store.searchAccepted(query);
      const rows = [
        ...facts.map((fact) => `${fact.key}: ${fact.value}`),
        ...lessons.map((lesson) => `${lesson.rule} [${lesson.category}]`),
      ];
      return {
        content: [{ type: "text", text: rows.join("\n") || "No accepted memories found." }],
        details: {},
      };
    },
  });
}

async function learnFromInputs(
  ctx: any,
  store: MemoryStore,
  inputs: readonly string[],
  settings: MemorySettings,
  signal: AbortSignal,
  isCurrent: () => boolean,
): Promise<number> {
  const selector = await consolidationSelector(ctx, settings.consolidationModel);
  const modelRef = parseModel(selector);
  if (!modelRef) throw new Error("consolidationModel must be a tier or provider/model-id");
  const model = ctx.modelRegistry.find(modelRef.provider, modelRef.id);
  if (!model) throw new Error(`Consolidation model ${selector} is unavailable`);
  if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
    throw new Error(`No configured authentication for ${selector}`);
  }
  const facts = store
    .listSemantic("accepted", 100)
    .map((fact) => ({ key: fact.key, value: fact.value }));
  const lessons = store
    .listAcceptedLessons()
    .map((lesson) => ({ rule: lesson.rule, category: lesson.category }));
  let result: any;
  try {
    result = await ctx.modelRegistry.complete(
      model,
      {
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: buildConsolidationPrompt(inputs, facts, lessons),
              },
            ],
            timestamp: Date.now(),
          },
        ],
      },
      {
        signal,
        maxTokens: 1200,
        reasoningEffort: "low",
        cacheRetention: "none",
      },
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Consolidation model request failed.\n${detail}`);
  }
  signal.throwIfAborted();
  const hasErrorMessage =
    typeof result.errorMessage === "string" && result.errorMessage.trim().length > 0;
  if (result.stopReason === "error" || result.stopReason === "aborted" || hasErrorMessage) {
    const detail = hasErrorMessage ? result.errorMessage : result.stopReason;
    throw new Error(`Consolidation model request failed.\n${detail}`);
  }
  const response = result.content
    .map((part: any) => (part.type === "text" ? part.text : ""))
    .join("\n");
  if (!isCurrent()) throw new Error("Memory session is no longer current");
  const project = ctx.cwd ? projectSlug(ctx.cwd) : undefined;
  return applyExtracted(store, parseConsolidationResponse(response), project);
}

async function requestTriage(
  store: MemoryStore,
  ctx: ExtensionContext,
  signal: AbortSignal,
  isCurrent: () => boolean,
  configuredModel: string,
): Promise<{ actions: TriageAction[]; snapshot: ReturnType<MemoryStore["pendingSnapshot"]> }> {
  const snapshot = store.pendingSnapshot();
  const selector = await consolidationSelector(ctx, configuredModel);
  const modelRef = parseModel(selector);
  if (!modelRef) throw new Error("consolidationModel must be a tier or provider/model-id");
  const model = ctx.modelRegistry.find(modelRef.provider, modelRef.id);
  if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) {
    throw new Error(`Consolidation model ${selector} is unavailable or unauthenticated`);
  }
  const entries = [
    ...snapshot.facts.map((fact) => ({ id: `fact:${fact.key}`, fact })),
    ...snapshot.lessons.map((lesson) => ({ id: `lesson:${lesson.id}`, lesson })),
  ];
  const proposals: TriageAction[] = [];
  for (let offset = 0; offset < entries.length; offset += 250) {
    signal.throwIfAborted();
    const page = entries.slice(offset, offset + 250);
    const pageFacts = page.flatMap((entry) => ("fact" in entry ? [entry.fact] : []));
    const pageLessons = page.flatMap((entry) => ("lesson" in entry ? [entry.lesson] : []));
    const result = await raceWithAbort(
      ctx.modelRegistry.complete(
        model,
        {
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: buildTriagePrompt({ facts: pageFacts, lessons: pageLessons }),
                },
              ],
              timestamp: Date.now(),
            },
          ],
        },
        { signal, maxTokens: 1600, reasoningEffort: "low", cacheRetention: "none" },
      ),
      signal,
    );
    signal.throwIfAborted();
    if (result.stopReason === "error" || result.stopReason === "aborted" || result.errorMessage) {
      throw new Error("Memory triage model request failed.");
    }
    if (!isCurrent()) return { actions: [], snapshot };
    const response = result.content
      .map((part: any) => (part.type === "text" ? part.text : ""))
      .join("\n");
    const pageIds = new Set(page.map((entry) => entry.id));
    proposals.push(
      ...parseTriageResponse(response).filter((proposal) =>
        proposal.action === "reject"
          ? pageIds.has(proposal.item)
          : pageIds.has(proposal.source) && pageIds.has(proposal.target),
      ),
    );
  }
  const available = new Set(entries.map((entry) => entry.id));
  return {
    snapshot,
    actions: proposals.filter((proposal) =>
      proposal.action === "reject"
        ? available.has(proposal.item)
        : available.has(proposal.source) && available.has(proposal.target),
    ),
  };
}

type TriageBatch = Awaited<ReturnType<typeof requestTriage>>;

function sameTriageSnapshot(
  left: ReturnType<MemoryStore["pendingSnapshot"]>,
  right: ReturnType<MemoryStore["pendingSnapshot"]>,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function reviewTriageBatch(
  store: MemoryStore,
  ctx: any,
  isCurrent: () => boolean,
  configuredModel: string,
  controller: AbortController,
  prepared?: TriageBatch,
): Promise<boolean> {
  const snapshot = store.pendingSnapshot();
  if (snapshot.facts.length + snapshot.lessons.length < TRIAGE_THRESHOLD) return false;
  const timeout = setTimeout(() => controller.abort(), TRIAGE_TIMEOUT_MS);
  timeout.unref?.();
  try {
    const batch =
      prepared && sameTriageSnapshot(snapshot, prepared.snapshot)
        ? prepared
        : await requestTriage(store, ctx, controller.signal, isCurrent, configuredModel);
    clearTimeout(timeout);
    if (!isCurrent()) return true;
    if (batch.actions.length === 0) return true;
    const facts = new Map(batch.snapshot.facts.map((fact) => [`fact:${fact.key}`, fact]));
    const lessons = new Map(
      batch.snapshot.lessons.map((lesson) => [`lesson:${lesson.id}`, lesson]),
    );
    const referenced = new Set(
      batch.actions.flatMap((action) =>
        action.action === "reject" ? [action.item] : [action.source, action.target],
      ),
    );
    const items = [...referenced].map((id) => {
      const fact = facts.get(id);
      if (fact) {
        return {
          id,
          kind: "fact",
          key: fact.key,
          value: fact.value,
          scope: fact.key.startsWith("project.")
            ? fact.key.split(".").slice(0, 2).join(".")
            : "global",
          updated_at: fact.updated_at,
        };
      }
      const lesson = lessons.get(id)!;
      return {
        id,
        kind: "lesson",
        rule: lesson.rule,
        category: lesson.category,
        project: lesson.project,
        negative: lesson.negative,
        updated_at: lesson.updated_at,
      };
    });
    const edited = await ctx.ui.editor(
      "Review source details and proposed actions. Edit or remove actions, then submit the batch.",
      JSON.stringify({ items, actions: batch.actions }, null, 2),
    );
    if (edited === undefined || !isCurrent()) return true;
    const actions = parseHumanTriageResponse(edited);
    if (!actions) {
      notify(ctx, "The triage batch has unsupported actions. Review it again.", "warning");
      return true;
    }
    try {
      const changed = store.applyTriageBatch(batch.snapshot, actions);
      notify(ctx, `Memory triage updated ${changed} pending items.`);
    } catch (error) {
      notify(ctx, error instanceof Error ? error.message : String(error), "warning");
    }
    return true;
  } finally {
    clearTimeout(timeout);
  }
}

async function reviewPending(
  store: MemoryStore,
  ctx: any,
  isCurrent: () => boolean,
  configuredModel: string,
  controller: AbortController,
  prepared?: TriageBatch,
): Promise<void> {
  const pendingAtStart = store.countPending();
  if (pendingAtStart >= TRIAGE_THRESHOLD) {
    try {
      await reviewTriageBatch(store, ctx, isCurrent, configuredModel, controller, prepared);
    } catch (error) {
      if (controller.signal.aborted || !isCurrent()) return;
      notify(
        ctx,
        `Memory triage failed. ${error instanceof Error ? error.message : String(error)}`,
        "warning",
      );
    }
    if (controller.signal.aborted || !isCurrent()) return;
  }
  store.expirePending(new Date().toISOString());
  const { facts, lessons } = store.pendingSnapshot();
  const options = [
    ...lessons.map((lesson) => ({
      label: `lesson:${lesson.id}`,
      detail: lesson.rule,
      expected: lesson.rule,
      choice: `Lesson ${lesson.id.slice(0, 8)}: ${lesson.rule}`,
    })),
    ...facts.map((fact) => ({
      label: `fact:${fact.key}`,
      detail: `${fact.key}: ${fact.value}`,
      expected: fact.value,
      choice: `Fact ${fact.key}: ${fact.value}`,
    })),
  ];
  if (options.length === 0) {
    notify(ctx, "There are no pending memories.");
    return;
  }
  const selected = await ctx.ui.select(
    "Review pending memory",
    options.map((item) => item.choice),
  );
  if (!selected || !isCurrent()) return;
  const index = options.findIndex((item) => item.choice === selected);
  const item = options[index];
  if (!item) return;
  const action = await ctx.ui.select("Choose an action", ["accept", "edit", "reject", "forget"]);
  if (!action || !isCurrent()) return;
  if (item.label.startsWith("lesson:")) {
    const id = item.label.slice("lesson:".length);
    if (action === "accept" && !store.setLessonStatus(id, "accepted", item.expected)) {
      notify(ctx, "Memory changed during review. Review it again before accepting.", "warning");
      return;
    }
    if (action === "reject") store.setLessonStatus(id, "rejected", item.expected);
    if (action === "forget") store.deleteLesson(id);
    if (action === "edit") {
      const replacement = await ctx.ui.input("Edit lesson", item.detail);
      if (replacement?.trim() && isCurrent()) store.editLesson(id, replacement);
    }
  } else {
    const key = item.label.slice("fact:".length);
    if (action === "accept" && !store.setSemanticStatus(key, "accepted", item.expected)) {
      notify(ctx, "Memory changed during review. Review it again before accepting.", "warning");
      return;
    }
    if (action === "reject") store.setSemanticStatus(key, "rejected", item.expected);
    if (action === "forget") store.deleteSemantic(key);
    if (action === "edit") {
      const value = store.getSemantic(key)?.value ?? "";
      const replacement = await ctx.ui.input("Edit fact value", value);
      if (replacement?.trim() && isCurrent()) store.editSemantic(key, replacement);
    }
  }
  if (isCurrent()) notify(ctx, "Memory review updated.");
}

export default function memoryExtension(
  pi: ExtensionAPI,
  dependencies?: Partial<RuntimeDependencies>,
): void {
  let store: MemoryStore | undefined;
  let settings: MemorySettings = {
    enabled: true,
    autoLearn: true,
    consolidationModel: DEFAULT_MODEL,
    lessonInjection: "selective",
  };
  let generation = 0;
  let closed = false;
  let learning: Promise<number> | undefined;
  let learnController: AbortController | undefined;
  let reviewController: AbortController | undefined;
  let observedInputs: string[] = [];
  let confirmedInputs: ConfirmedInput[] = [];
  let nextInputId = 0;
  let lastAutoAttemptInputId = 0;
  let autoTimer: ReturnType<typeof setTimeout> | undefined;
  let maintenanceTimer: ReturnType<typeof setTimeout> | undefined;
  let maintenanceController: AbortController | undefined;
  let maintenanceWork: Promise<void> | undefined;
  let preparedTriage: { store: MemoryStore; batch: TriageBatch } | undefined;
  let currentContext: any;
  let settled = false;
  let uiPromptActive = false;
  let reviewActive = false;
  let unsubscribePaseoInput: (() => void) | undefined;

  const readSettings = dependencies?.readSettings ?? readMemorySettings;
  const openDatabase =
    dependencies?.openDatabase ??
    ((path) => openLocalDatabase(path, (safePath) => new MemoryStore(safePath)));
  const getStore = (ctx: any) => getEligibleStore(store, ctx);

  function clearAutoTimer(): void {
    if (autoTimer !== undefined) clearTimeout(autoTimer);
    autoTimer = undefined;
  }

  function clearMaintenanceTimer(): void {
    if (maintenanceTimer !== undefined) clearTimeout(maintenanceTimer);
    maintenanceTimer = undefined;
  }

  function recordActivity(): void {
    settled = false;
    clearAutoTimer();
    clearMaintenanceTimer();
    maintenanceController?.abort();
  }

  function updatePendingHint(ctx: any): void {
    if (!ctx?.hasUI) return;
    const count = getStore(ctx)?.countPending() ?? 0;
    const pending = count > 0 ? `${count} pending` : "";
    const activity = learning ? "learning …" : "";
    const hint = [activity, pending].filter(Boolean).join(" · ");
    ctx.ui.setStatus(MEMORY_STATUS_KEY, hint ? `Memory: ${hint}` : undefined);
  }

  function isCurrentSession(ctx: any, activeStore: MemoryStore, token: number): boolean {
    return !closed && generation === token && getStore(ctx) === activeStore;
  }

  function startLearning(ctx: any, automatic = false): void {
    const activeStore = getStore(ctx);
    if (!activeStore || closed) return;
    if (learning || reviewActive || maintenanceWork) {
      if (!automatic) notify(ctx, "Another memory operation is already running.", "warning");
      return;
    }
    if (confirmedInputs.length === 0) {
      if (!automatic) {
        notify(ctx, "No confirmed human input is available to learn from.", "warning");
      }
      return;
    }
    clearAutoTimer();
    const sessionGeneration = generation;
    const controller = new AbortController();
    const isCurrent = () => isCurrentSession(ctx, activeStore, sessionGeneration);
    let timedOut = false;
    learnController = controller;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, MODEL_TIMEOUT_MS);
    timeout.unref?.();
    const inputBatch = [...confirmedInputs];
    // A failed automatic attempt needs fresh human turns, not another idle notification.
    lastAutoAttemptInputId = nextInputId;
    const work = raceWithAbort(
      learnFromInputs(
        ctx,
        activeStore,
        inputBatch.map((input) => input.text),
        settings,
        controller.signal,
        isCurrent,
      ),
      controller.signal,
    );
    learning = work;
    updatePendingHint(ctx);
    void work
      .then((count) => {
        if (!isCurrent()) return;
        const consumed = new Set(inputBatch.map((input) => input.id));
        confirmedInputs = confirmedInputs.filter((input) => !consumed.has(input.id));
        // The status bar's pending count already reports new candidates.
        updatePendingHint(ctx);
      })
      .catch((error) => {
        if (!isCurrent()) return;
        const message = timedOut
          ? "Memory learning timed out. Inputs remain available to retry."
          : `Memory learning failed.\n${error instanceof Error ? error.message : String(error)}`;
        notify(ctx, message, "error");
      })
      .finally(() => {
        clearTimeout(timeout);
        if (learnController === controller) learnController = undefined;
        if (learning === work) learning = undefined;
        if (!isCurrent()) return;
        updatePendingHint(ctx);
        if (settled) {
          scheduleAutoLearning(currentContext);
          scheduleMaintenance(currentContext);
        }
      });
    if (!automatic) notify(ctx, "Memory learning started. New candidates will require review.");
  }

  function canAutoLearn(ctx: any): boolean {
    const freshInputs = confirmedInputs.filter((input) => input.id > lastAutoAttemptInputId);
    return (
      !closed &&
      settings.autoLearn !== false &&
      settled &&
      !uiPromptActive &&
      !reviewActive &&
      !maintenanceWork &&
      !learning &&
      getStore(ctx) !== undefined &&
      freshInputs.length >= AUTO_LEARN_MIN_INPUTS &&
      ctx.isIdle?.() === true &&
      ctx.hasPendingMessages?.() === false
    );
  }

  function scheduleAutoLearning(ctx: any): void {
    clearAutoTimer();
    currentContext = ctx;
    if (!canAutoLearn(ctx)) return;
    const sessionGeneration = generation;
    const activeStore = store;
    autoTimer = setTimeout(() => {
      autoTimer = undefined;
      if (
        generation !== sessionGeneration ||
        store !== activeStore ||
        currentContext !== ctx ||
        !canAutoLearn(ctx)
      ) {
        return;
      }
      startLearning(ctx, true);
    }, AUTO_LEARN_IDLE_MS);
    autoTimer.unref?.();
  }

  function canMaintain(ctx: any): boolean {
    const freshInputs = confirmedInputs.filter((input) => input.id > lastAutoAttemptInputId);
    return (
      !closed &&
      !reviewActive &&
      !maintenanceWork &&
      !learning &&
      !(settings.autoLearn !== false && freshInputs.length >= AUTO_LEARN_MIN_INPUTS) &&
      !uiPromptActive &&
      getStore(ctx) !== undefined &&
      ctx.isIdle?.() === true &&
      ctx.hasPendingMessages?.() === false
    );
  }

  function scheduleMaintenance(ctx: any, delay = MAINTENANCE_IDLE_MS): void {
    clearMaintenanceTimer();
    currentContext = ctx;
    if (!canMaintain(ctx)) return;
    const sessionGeneration = generation;
    const activeStore = store;
    maintenanceTimer = setTimeout(() => {
      maintenanceTimer = undefined;
      if (
        generation !== sessionGeneration ||
        store !== activeStore ||
        currentContext !== ctx ||
        !canMaintain(ctx)
      )
        return;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), TRIAGE_TIMEOUT_MS);
      timeout.unref?.();
      maintenanceController = controller;
      const sessionIsCurrent = () => isCurrentSession(ctx, activeStore!, sessionGeneration);
      const isCurrent = () => !controller.signal.aborted && sessionIsCurrent();
      const work = (async () => {
        try {
          if (activeStore!.countPending() >= TRIAGE_THRESHOLD) {
            const existing =
              preparedTriage && preparedTriage.store === activeStore
                ? preparedTriage.batch
                : undefined;
            const currentSnapshot = activeStore!.pendingSnapshot();
            if (!existing || !sameTriageSnapshot(currentSnapshot, existing.snapshot)) {
              try {
                const batch = await requestTriage(
                  activeStore!,
                  ctx,
                  controller.signal,
                  isCurrent,
                  settings.consolidationModel,
                );
                if (isCurrent()) preparedTriage = { store: activeStore!, batch };
              } catch (error) {
                if (isCurrent()) {
                  const detail = error instanceof Error ? error.message : String(error);
                  notify(ctx, `Memory triage preparation failed. ${detail}`, "warning");
                }
              }
            }
          }
          if (sessionIsCurrent()) activeStore!.expirePending(new Date().toISOString());
        } finally {
          clearTimeout(timeout);
        }
      })();
      maintenanceWork = work;
      void work
        .catch((error) => {
          if (isCurrent()) {
            notify(ctx, `Memory maintenance failed. ${String(error)}`, "warning");
          }
        })
        .finally(() => {
          if (maintenanceWork === work) maintenanceWork = undefined;
          if (maintenanceController === controller) maintenanceController = undefined;
          if (!sessionIsCurrent()) return;
          updatePendingHint(ctx);
          if (settled) {
            if (canAutoLearn(ctx)) startLearning(ctx, true);
            else scheduleAutoLearning(ctx);
          }
          scheduleMaintenance(ctx, MAINTENANCE_INTERVAL_MS);
        });
    }, delay);
    maintenanceTimer.unref?.();
  }

  function handlePaseoInput(event: unknown): void {
    const ctx = currentContext;
    if (closed || settings.enabled === false || !isMainInteractiveContext(ctx)) return;
    if (!ctx || !getStore(ctx)) return;
    const text = (event as { text?: unknown } | undefined)?.text;
    if (typeof text !== "string") return;
    const input = text.trim();
    if (!input || input.length > MAX_INPUT_CHARS) return;
    confirmedInputs.push({ id: ++nextInputId, text: input });
    if (confirmedInputs.length > MAX_INPUT_COUNT) confirmedInputs.shift();
    clearAutoTimer();
    clearMaintenanceTimer();
    maintenanceController?.abort();
    if (settled) {
      scheduleAutoLearning(ctx);
      scheduleMaintenance(ctx);
    }
  }

  registerSearchTool(pi, getStore);

  pi.on("input", (event: InputEvent, ctx) => {
    recordActivity();
    if (!isMainInteractiveContext(ctx) || event.source !== "interactive") return;
    const text = event.text?.trim();
    if (!text || text.length > MAX_INPUT_CHARS) return;
    observedInputs.push(text);
    if (observedInputs.length > MAX_INPUT_COUNT) observedInputs.shift();
  });

  pi.on("session_start", async (_event, ctx) => {
    unsubscribePaseoInput?.();
    unsubscribePaseoInput = pi.events.on("paseo:user-input", handlePaseoInput);
    recordActivity();
    uiPromptActive = false;
    clearPendingHint();
    currentContext = ctx;
    closed = true;
    generation += 1;
    learnController?.abort();
    learnController = undefined;
    reviewController?.abort();
    reviewController = undefined;
    maintenanceController?.abort();
    maintenanceController = undefined;
    maintenanceWork = undefined;
    preparedTriage = undefined;
    reviewActive = false;
    learning = undefined;
    store?.close();
    store = undefined;
    observedInputs = [];
    confirmedInputs = [];
    lastAutoAttemptInputId = nextInputId;
    if (!isMainInteractiveContext(ctx)) return;
    const sessionGeneration = generation;
    closed = false;
    try {
      const loadedSettings = await readSettings();
      if (closed || generation !== sessionGeneration) return;
      settings = loadedSettings;
      if (!settings.enabled) return;
      const openedStore = await openDatabase(stateDatabasePath());
      if (closed || generation !== sessionGeneration) {
        openedStore.close();
        return;
      }
      store = openedStore;
      updatePendingHint(ctx);
      scheduleMaintenance(ctx);
    } catch (error) {
      if (closed || generation !== sessionGeneration) return;
      closed = true;
      notify(ctx, error instanceof Error ? error.message : String(error), "error");
    }
  });

  pi.on("agent_start", recordActivity);
  pi.on("tool_execution_start", recordActivity);
  pi.on("ui_prompt_start", () => {
    uiPromptActive = true;
    clearAutoTimer();
  });
  pi.on("ui_prompt_end", (_event, ctx) => {
    uiPromptActive = false;
    if (settled) {
      scheduleAutoLearning(ctx);
      scheduleMaintenance(ctx);
    }
  });
  pi.on("agent_settled", (_event, ctx) => {
    settled = true;
    scheduleAutoLearning(ctx);
    scheduleMaintenance(ctx);
  });
  pi.on("before_agent_start", (event: StartEvent, ctx) => {
    recordActivity();
    const currentStore = getStore(ctx);
    if (!currentStore || event.messageType !== "user" || !event.prompt) {
      observedInputs = [];
      return;
    }
    const inputIndex = observedInputs.lastIndexOf(event.prompt.trim());
    if (inputIndex < 0) {
      observedInputs = [];
      return;
    }
    observedInputs.splice(0, inputIndex + 1);
    confirmedInputs.push({
      id: ++nextInputId,
      text: event.prompt.trim().slice(0, MAX_INPUT_CHARS),
    });
    if (confirmedInputs.length > MAX_INPUT_COUNT) confirmedInputs.shift();
    const block = buildContextBlock(
      currentStore,
      event.prompt,
      ctx.cwd,
      recalledInContext(ctx.sessionManager),
      settings.lessonInjection,
    );
    if (!block.text) return;
    return {
      message: {
        customType: "pi-memory-recall",
        content: block.text,
        display: false,
        details: block.included,
      },
    };
  });

  pi.registerCommand("memory", {
    description: "Learn, review, search, and forget approved memory",
    handler: async (args, ctx) => {
      clearAutoTimer();
      currentContext = ctx;
      const activeStore = getStore(ctx);
      if (!activeStore) {
        notify(ctx, "Memory is available only in the main interactive TUI.", "warning");
        return;
      }
      const action = args.trim().split(/\s+/, 1)[0] || "review";
      if (action === "cancel") {
        clearMaintenanceTimer();
        const wasRunning = Boolean(maintenanceController || reviewController);
        maintenanceController?.abort();
        reviewController?.abort();
        if (wasRunning) notify(ctx, "Memory triage cancellation requested.");
        else notify(ctx, "No memory triage is running.");
        return;
      }
      if (action === "learn") {
        clearMaintenanceTimer();
        maintenanceController?.abort();
        if (maintenanceWork) await maintenanceWork.catch(() => undefined);
        startLearning(ctx);
        return;
      }
      if (action === "review") {
        if (learning) {
          notify(ctx, "Memory learning is running. Review it after learning completes.", "warning");
          return;
        }
        if (reviewActive) {
          notify(ctx, "Memory review is already running.", "warning");
          return;
        }
        reviewActive = true;
        reviewController = new AbortController();
        const activeReviewController = reviewController;
        const reviewGeneration = generation;
        try {
          clearMaintenanceTimer();
          maintenanceController?.abort();
          if (maintenanceWork) await maintenanceWork.catch(() => undefined);
          const prepared = preparedTriage?.store === activeStore ? preparedTriage.batch : undefined;
          await reviewPending(
            activeStore,
            ctx,
            () =>
              !activeReviewController.signal.aborted &&
              isCurrentSession(ctx, activeStore, reviewGeneration),
            settings.consolidationModel,
            activeReviewController,
            prepared,
          );
          if (preparedTriage?.batch === prepared) preparedTriage = undefined;
        } finally {
          if (reviewController === activeReviewController) {
            reviewController = undefined;
            reviewActive = false;
          }
        }
        if (isCurrentSession(ctx, activeStore, reviewGeneration)) {
          updatePendingHint(ctx);
          scheduleAutoLearning(ctx);
          scheduleMaintenance(ctx, MAINTENANCE_INTERVAL_MS);
        }
        return;
      }
      if (action === "search") {
        const query = args.trim().slice("search".length).trim();
        const results = [
          ...activeStore.searchAcceptedSemantic(query).map((fact) => `${fact.key}: ${fact.value}`),
          ...activeStore.searchAccepted(query).map((lesson) => lesson.rule),
        ];
        notify(ctx, results.join("\n") || "No accepted memories found.");
        scheduleAutoLearning(ctx);
        return;
      }
      if (action === "forget") {
        const forgetGeneration = generation;
        const query = args.trim().slice("forget".length).trim().slice(0, MAX_INPUT_CHARS);
        await forgetMemory(
          activeStore,
          ctx,
          () => isCurrentSession(ctx, activeStore, forgetGeneration),
          query,
        );
        if (isCurrentSession(ctx, activeStore, forgetGeneration)) {
          updatePendingHint(ctx);
          scheduleAutoLearning(ctx);
        }
        return;
      }
      notify(
        ctx,
        "Use /memory learn, /memory review, /memory search <query>, or /memory forget [query].",
      );
      scheduleAutoLearning(ctx);
    },
  });

  function clearPendingHint(): void {
    try {
      if (currentContext?.hasUI) currentContext.ui.setStatus(MEMORY_STATUS_KEY, undefined);
    } catch {
      // Session replacement may already have invalidated the old UI context.
    }
  }

  pi.on("session_shutdown", () => {
    unsubscribePaseoInput?.();
    unsubscribePaseoInput = undefined;
    recordActivity();
    clearPendingHint();
    currentContext = undefined;
    closed = true;
    generation += 1;
    learnController?.abort();
    learnController = undefined;
    reviewController?.abort();
    reviewController = undefined;
    maintenanceController?.abort();
    maintenanceController = undefined;
    maintenanceWork = undefined;
    preparedTriage = undefined;
    reviewActive = false;
    learning = undefined;
    const oldStore = store;
    store = undefined;
    oldStore?.close();
    observedInputs = [];
    confirmedInputs = [];
  });
}

async function forgetMemory(
  store: MemoryStore,
  ctx: any,
  isCurrent: () => boolean,
  query = "",
): Promise<void> {
  const acceptedFacts = query
    ? store.searchAcceptedSemantic(query, 50)
    : store.listSemantic("accepted", 100);
  const acceptedLessons = query
    ? store.searchAccepted(query, 50)
    : store.listLessons("accepted", undefined, undefined, 100);
  const options = [
    ...acceptedFacts.map((fact) => ({
      choice: `fact:${fact.key} — ${fact.value}`,
      key: fact.key,
      expected: fact.value,
      kind: "fact" as const,
    })),
    ...acceptedLessons.map((lesson) => ({
      choice: `lesson:${lesson.id} — ${lesson.rule}`,
      key: lesson.id,
      expected: lesson.rule,
      kind: "lesson" as const,
    })),
  ];
  const selected = await ctx.ui.select(
    "Forget accepted memory",
    options.map((option) => option.choice),
  );
  if (!selected || !isCurrent()) return;
  const option = options.find((item) => item.choice === selected);
  if (!option) return;
  if (option.kind === "fact") {
    store.forgetAcceptedSemantic(option.key, option.expected);
  } else {
    store.forgetAcceptedLesson(option.key, option.expected);
  }
}
