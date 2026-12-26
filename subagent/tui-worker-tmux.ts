import { rootPromptEnvironment } from "../shared/root-prompt-relay.ts";
import { LaunchFailedBeforeProcess } from "./launch-record.ts";
import { LaunchCommitProtocol } from "./launch-commit.ts";
import {
  step as launchStep,
  type State as LaunchState,
  type Event as LaunchEvent,
  type Readiness,
} from "./launch-commit-machine.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, readFile, readdir, realpath, writeFile, copyFile, chmod } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { JOB_REAP_TIMEOUT_MS } from "../shared/job-reap-timeout.ts";
import { BackgroundJobManager, resolveExecutable } from "../background-job/manager.ts";
import { JobStore } from "../background-job/store.ts";
import { WatchManager } from "../background-job/watch.ts";
import { SystemdBackend } from "../background-job/systemd.ts";
import {
  TUI_WORKER_DISCOVERY_ENV,
  TUI_WORKER_MANIFEST_ENV,
} from "../shared/tui-worker-protocol.ts";
import type { TuiWorkerManifest, TuiWorkerPlacement } from "../shared/tui-worker-protocol.ts";
import {
  TuiWorkerStore,
  MAX_PI_AUTO_GOAL_STATE_BYTES,
  atomicPrivateJson,
  privateJsonBytes,
  readPrivateJson,
  validateWorkerPaths,
} from "./tui-worker-store.ts";
import { callTuiWorker, isRetainedWorkerStatus } from "./tui-worker-client.ts";
import { processIdentity } from "./process-identity.ts";
import { SCOPE_STOP_GRACE_S, stopWorkerScope, workerRunning, workerUnit } from "./worker-scope.ts";
export { processIdentity, processIsAlive } from "./process-identity.ts";
import { TaskNameStore } from "./task-name-store.ts";
import { managedGoalBinding, validateManagedGoalAssignment } from "./managed-goal.ts";
import {
  isPiAutoDraftId,
  piAutoGoalHostConfigurationEnvironment,
  piAutoGoalStateDirectory,
} from "./pi-auto-goal-environment.ts";
import { buildPiAutoRepositoryBindings } from "./pi-auto-repository-bindings.ts";
export {
  buildPiAutoRepositoryBindings,
  forgeRepository,
  gitForgeRepository,
} from "./pi-auto-repository-bindings.ts";
import { guidanceLaunchEnvironment } from "./guidance.ts";
import { subagentTmuxName, subagentTmuxAlias } from "./tui-names.ts";
import { initializeWorkerSession } from "./worker-session.ts";
import { ownerLockPath } from "./owner-lock.ts";

const exec = promisify(execFile);
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const WORKER_STATE_ENV = [
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_DIRS",
  "XDG_DATA_DIRS",
  "PI_CODING_AGENT_SESSION_DIR",
  "PI_SUPERVISED_SESSION_DIR",
  "PI_TUI_WORKER_STATE_ROOT",
  "PI_BACKGROUND_JOB_STORE_ROOT",
] as const;

const PASEO_BINDING_ENV = [
  "PI_PASEO_EXISTING_AGENT_ID",
  "PI_PASEO_AGENT_SOCKET",
  "PI_PASEO_FORK_CREATED",
  "PI_PASEO_TMUX_TARGET",
  "PI_PASEO_ROOT_TUI_KIND",
];
function workerStateEnvironment(): { remove: string[]; forward: Record<string, string> } {
  return {
    remove: [...WORKER_STATE_ENV, "PI_CODING_AGENT_DIR"],
    forward: {
      ...Object.fromEntries(
        WORKER_STATE_ENV.flatMap((name) =>
          process.env[name] === undefined ? [] : [[name, process.env[name]!]],
        ),
      ),
      // Use Pi's resolved caller config, including its normal default.
      PI_CODING_AGENT_DIR: getAgentDir(),
    },
  };
}
/**
 * The worker extension to launch. A Nix install links it under the agent directory, and a
 * deploy relinks that path to the new bundle. Pi resolves the path again on every reload, so a
 * reloaded worker runs the deployed code. The bundle path this module runs from never changes.
 */
export function workerExtensionPath(agentDir = getAgentDir()): string {
  const deployed = join(agentDir, "extensions", "subagent", "tui-worker-extension.ts");
  return existsSync(deployed)
    ? deployed
    : fileURLToPath(new URL("./tui-worker-extension.ts", import.meta.url));
}
const WORKER_STATUS_TIMEOUT_MS = 10_000;
const WORKER_CONTROL_TOOLS = ["notify_parent", "task_outcome", "request_guidance", "guidance"];
/** Pi Auto cold boot can exceed the native worker startup budget. */
export const PI_AUTO_READY_TIMEOUT_MS = 10 * 60_000;
export const workerReadyTimeoutMs = (manifest: Pick<TuiWorkerManifest, "piAutoGoal">) =>
  manifest.piAutoGoal ? PI_AUTO_READY_TIMEOUT_MS : 30_000;
const TMUX_COMMAND_TIMEOUT_MS = 5000;
/** Holds the workers of a parent that runs outside tmux. */
const DETACHED_SESSION = "pi-subagents";
/** Ceiling for one launch, about 10 minutes at the 0.05 s poll interval. */
const LAUNCH_GATE_MAX_POLLS = 12_000;
/** What tmux answers once its server has exited. */
const TMUX_SERVER_GONE = /no server running|error connecting to/;

export interface LaunchGate {
  marker: string;
  unit: string;
  ready: string;
  abort: string;
  ownerLock: string;
  command: string;
  maxPolls?: number;
}

/**
 * Shell that starts the attempt's scope and holds the pane until the parent commits launch
 * metadata. It waits while the parent is alive, because the tmux bookkeeping before the commit
 * can take long on a busy server. It exits early when the parent dies or abandons the launch,
 * and gives up at a fixed ceiling. The scope keeps the pane's terminal, so typing reaches Pi.
 */
export function launchGateShell(gate: LaunchGate): string {
  const maxPolls = gate.maxPolls ?? LAUNCH_GATE_MAX_POLLS;
  const wait =
    `tmux wait-for -S ${gate.unit}; i=0; while [ ! -f ${quote(gate.ready)} ]; do ` +
    `[ ! -e ${quote(gate.abort)} ] || exit 125; ` +
    `flock --nonblock --no-fork -E 75 ${quote(gate.ownerLock)} true; ` +
    `[ "$?" -eq 75 ] || exit 125; ` +
    `i=$((i+1)); [ "$i" -lt ${maxPolls} ] || exit 125; sleep 0.05; done; ` +
    `exec ${gate.command}`;
  return (
    `PASEO_MANAGED_LAUNCH=${gate.marker}; exec systemd-run --user --scope --quiet --collect ` +
    `--unit ${gate.unit} --property TimeoutStopSec=${SCOPE_STOP_GRACE_S} ` +
    `-- /bin/sh -c ${quote(wait)}`
  );
}
const REAP_RESPONSE_MARGIN_MS = 10_000;
export const verificationBudget = (manifest: Pick<TuiWorkerManifest, "verification">) =>
  manifest.verification?.length
    ? manifest.verification.reduce(
        (total, gate) => total + (gate.timeoutMs ?? 120_000) + 20_000,
        10_000,
      )
    : 10_000;
export const prepareReapBudget = (manifest: Pick<TuiWorkerManifest, "verification">) =>
  verificationBudget(manifest) + JOB_REAP_TIMEOUT_MS + REAP_RESPONSE_MARGIN_MS;
const NONCE = "@pi_tui_worker_nonce";
const GROUP = "@pi_subagent_group_id";

type StartupTimeoutReason =
  | "no-ready-report"
  | "status-unanswered"
  | "not-ready-for-prompts"
  | "project-trust-prompt";
const STARTUP_TIMEOUT_DETAIL: Record<StartupTimeoutReason, string> = {
  "no-ready-report": "The worker never reported ready and never answered a status request.",
  "status-unanswered": "The worker reported ready but never answered a status request.",
  "not-ready-for-prompts": "The worker answered but never became ready for prompts.",
  "project-trust-prompt": "The worker is waiting on a project trust prompt.",
};
/** The worker's own durable ready event for this attempt. Its scope says whether it still runs. */
function workerReportedReady(manifest: TuiWorkerManifest): boolean {
  try {
    const state = new TuiWorkerStore(dirname(manifest.sessionFile)).readState();
    return state.events.some(
      (event) => event.kind === "ready" && event.workerEpoch === manifest.workerEpoch,
    );
  } catch {
    return false;
  }
}
const PANE_REPLY_RETRIES = 3;
const PANE_REPLY_RETRY_MS = 50;
const pathWithin = (root: string, path: string) => {
  const part = relative(root, path);
  return !part || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`));
};
// Reloaded extension factories and separate backend instances must share ordering.
const aliasQueueKey = Symbol.for("pi-agent-extensions.worker-tmux-alias-queue.v1");
const aliasGlobals = globalThis as unknown as Record<
  symbol,
  Map<string, Promise<void>> | undefined
>;
const aliasQueues = (aliasGlobals[aliasQueueKey] ??= new Map<string, Promise<void>>());

/** Best-effort presentation: coalesce edits, retry unchanged desired aliases, stop on reload. */
/** Running background jobs a worker session started. Workers share the parent's
 * agent directory, so its job store holds them. Used to verify child jobs before reap. */
async function workerJobSessionId(
  sessionFile: string,
  workerDead: boolean,
  noHeaderMeansNoJobs = false,
): Promise<string | undefined> {
  let content: string;
  try {
    content = await readFile(sessionFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (workerDead) return undefined;
      throw new Error("Worker session identity unavailable. Refusing reap.");
    }
    throw new Error("Worker session is unavailable. Refusing reap.");
  }
  if (!content.trim()) {
    if (workerDead) return undefined;
    throw new Error("Worker session identity unavailable. Refusing reap.");
  }
  const firstLine = content.split("\n", 1)[0];
  let header: { type?: string; id?: string };
  try {
    header = JSON.parse(firstLine);
  } catch {
    if (workerDead && noHeaderMeansNoJobs) return undefined;
    throw new Error("Worker session identity is malformed. Refusing reap.");
  }
  if (header?.type !== "session" || typeof header.id !== "string") {
    if (workerDead && noHeaderMeansNoJobs) return undefined;
    throw new Error("Worker session identity unavailable. Refusing reap.");
  }
  return header.id;
}

export async function runningWorkerJobs(
  sessionFile: string,
  workerDead: boolean,
): Promise<string[] | undefined> {
  const sessionId = await workerJobSessionId(sessionFile, workerDead);
  if (sessionId === undefined) return undefined;
  const jobStore = join(getAgentDir(), "state", "background-jobs-v1");
  const jobs = join(jobStore, "jobs");
  let ids: string[];
  try {
    ids = await readdir(jobs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new Error("Worker job inventory is unavailable. Refusing reap.");
    try {
      await access(jobStore);
    } catch (missingStore) {
      if ((missingStore as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("Worker job inventory is unavailable. Refusing reap.");
    }
    throw new Error("Worker job inventory is unknown. Refusing reap.");
  }
  const running: string[] = [];
  for (const id of ids.filter((name) => /^job-[0-9a-f]{24}$/.test(name))) {
    let metadata: { sessionId?: string };
    try {
      metadata = JSON.parse(await readFile(join(jobs, id, "metadata.json"), "utf8"));
    } catch (error) {
      // A job directory without metadata was reaped or never started. It owns nothing.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error("Worker job inventory is unknown. Refusing reap.");
    }
    if (metadata.sessionId !== sessionId) continue;
    try {
      await access(join(jobs, id, "result.json"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") running.push(id);
      else throw new Error("Worker job inventory is unavailable. Refusing reap.");
    }
  }
  return running;
}

export class WorkerAliasProjection {
  private desired?: string;
  private applied?: string;
  private pending?: Promise<void>;
  private stopped = false;
  private warned?: string;
  private readonly apply: (alias: string) => Promise<void>;
  private readonly onError: (error: unknown) => void;
  constructor(
    apply: (alias: string) => Promise<void>,
    onError: (error: unknown) => void = () => {},
  ) {
    this.apply = apply;
    this.onError = onError;
  }
  request(alias: string): Promise<void> {
    if (!this.stopped) this.desired = alias;
    return this.retry();
  }
  retry(): Promise<void> {
    if (this.stopped || this.pending || !this.desired || this.desired === this.applied)
      return this.pending ?? Promise.resolve();
    let failedAlias: string | undefined;
    const operation = (async () => {
      while (!this.stopped && this.desired && this.desired !== this.applied) {
        const alias = this.desired;
        try {
          await this.apply(alias);
        } catch (error) {
          if (this.stopped) return;
          if (alias !== this.desired) continue;
          failedAlias = alias;
          if (this.warned !== alias) {
            this.warned = alias;
            try {
              this.onError(error);
            } catch {}
          }
          return; // The next metadata observation retries, even without a name revision.
        }
        this.applied = alias;
        this.warned = undefined;
      }
    })();
    this.pending = operation;
    const clear = () => {
      if (this.pending !== operation) return;
      this.pending = undefined;
      // A newer request can arrive between the drain finishing and this callback.
      // Resume it, but never spin on a failed unchanged alias without observation.
      if (!this.stopped && this.desired !== this.applied && this.desired !== failedAlias)
        void this.retry();
    };
    void operation.then(clear, clear);
    return operation;
  }
  stop(): void {
    this.stopped = true;
    this.desired = undefined;
  }
}

/** Records that this attempt's scope was stopped by force, for its owner and its Goal. */
export type TuiWorkerStopProof = { workerEpoch: string; paneId: string; stoppedAt: string };
const FORCE_STOP_PROOF_FILE = "force-stop-proof.json";
function forceStopProofMatches(
  manifest: TuiWorkerManifest,
  value: unknown,
): value is TuiWorkerStopProof {
  const proof = value as TuiWorkerStopProof | undefined;
  return (
    typeof proof?.workerEpoch === "string" &&
    typeof proof.paneId === "string" &&
    proof.workerEpoch === manifest.workerEpoch &&
    proof.paneId === manifest.placement?.paneId &&
    typeof proof.stoppedAt === "string" &&
    Number.isFinite(Date.parse(proof.stoppedAt))
  );
}
function workerRpcUnanswered(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return (
    ["ECONNREFUSED", "EPIPE", "ECONNRESET", "ETIMEDOUT"].includes(code ?? "") ||
    /timed? ?out|timeout|without receipt|disconnected|did not answer/i.test(
      error instanceof Error ? error.message : String(error),
    )
  );
}

/** Launch state carried from preparation into the commit that opens the gate. */
interface LaunchCommit {
  piAutoWorker?: string;
  piAutoManifestPath?: string;
  systemPromptFile?: string;
  piAutoStateDirectory?: string;
  piAutoRepositoryBindings?: NonNullable<TuiWorkerManifest["piAutoGoal"]>["repositoryBindings"];
  protocol: LaunchCommitProtocol;
  caller: TuiWorkerLaunch["caller"];
  store: TuiWorkerStore;
  gate: string;
  shell: string;
  cwd: string;
  nonce: string;
  runtimeId: string;
  workerEpoch: string;
  controlSocket: string;
  sessionFile: string;
  windowName: string;
  paneTitle: string;
  activityCwd: string;
}

export type TuiWorkerLaunch = {
  directory: string;
  /** Trusted reservation fence. Rechecked before allocation and before releasing Pi. */
  launchAllowed?: () => boolean;
  assignedGoal?: import("./managed-goal.ts").ManagedGoalAssignment;
  piAutoRepositories?: string[];
  piAutoStateDirectory?: string;
  piAutoResumeDraftId?: string;
  piAutoPriorResourceRecordPath?: string;
  piAutoPriorManifestPath?: string;
  piAutoResumeRepositoryBindings?: import("../workflows/delegated-goals.ts").GoalOriginBinding[];
  piAutoOriginBindings?: import("../workflows/delegated-goals.ts").GoalOriginBinding[];
  ownerSessionId: string;
  taskId: string;
  groupId: string;
  childId: string;
  attempt: number;
  cwd: string;
  /** Lexical path selected by trusted worktreeInfo precedence; launcher resolves before spawn. */
  activityCwd?: string;
  /** Exact provisioned root when activityCwd is selected from worktreeInfo. */
  worktreeRoot?: string;
  caller: TuiWorkerPlacement;
  foreground: boolean;
  /** Join a verified same-group window, including a staged foreground window. */
  groupWindowId?: string;
  /** Presentation only; supplied at creation, never used to locate workers. */
  windowName?: string;
  paneTitle?: string;
  displayName?: string;
  nameWindow?: boolean;
  /** Trusted actual parent runtime disposition, NOT a tool parameter. */
  parentDisposition: "native" | "guard-only" | "full" | "unavailable";
  launcher: string;
  launchMode: "guard-only" | "none" | "pi-auto-controller";
  model?: string;
  /** Captured from the owning runtime, never accepted from model tool arguments. */
  routingEnvironment?: Record<string, string>;
  systemPrompt?: string;
  acceptance?: string[];
  verification?: import("./acceptance.ts").VerificationGate[];
  cleanupWorktreesOnReap?: boolean;
  automaticWorktrees?: boolean;
  worktreeIdentity?: import("../shared/worker-worktree-context.ts").WorktreeIdentity;
  resumeSessionFile?: string;
  tools?: string[];
  operatorCapabilityHash?: string;
  workerExtension?: string;
};

/** Capture from trusted extension runtime, not from model-supplied tool args. */
export function tuiWorkerLaunchContract(
  parentDisposition: TuiWorkerLaunch["parentDisposition"],
  env: NodeJS.ProcessEnv = process.env,
): { launcher: string; launchMode: "guard-only" | "none" } {
  const launcher = env.PI_TUI_WORKER_LAUNCHER;
  const launchMode = env.PI_TUI_WORKER_LAUNCH_MODE;
  if (
    !launcher ||
    !isAbsolute(launcher) ||
    (launchMode !== "guard-only" && launchMode !== "none") ||
    parentDisposition === "full" ||
    parentDisposition === "unavailable" ||
    launchMode !== (parentDisposition === "guard-only" ? "guard-only" : "none")
  ) {
    throw new Error("Missing or mismatched trusted TUI worker launcher. Native fallback disabled");
  }
  return { launcher, launchMode };
}

export function piAutoControllerLaunchContract(
  parentDisposition: TuiWorkerLaunch["parentDisposition"],
  assignedGoal: import("./managed-goal.ts").ManagedGoalAssignment | undefined,
  authenticatedFullBridge: boolean,
  env: NodeJS.ProcessEnv = process.env,
): { launcher: string; launchMode: "pi-auto-controller" } {
  if (
    parentDisposition !== "full" ||
    !authenticatedFullBridge ||
    assignedGoal?.backend !== "pi-auto" ||
    env.PI_AGENTSH_REMOTE === "ssh" ||
    env.PI_AGENTSH_TARGET_KIND === "ssh" ||
    Boolean(env.PI_AGENTSH_REMOTE_TARGET?.trim())
  )
    throw new Error("Pi Auto controller launcher is restricted to local supervised Pi Auto Goals");
  validateManagedGoalAssignment(assignedGoal);
  const launcher = env.PI_TUI_PI_AUTO_CONTROLLER_LAUNCHER;
  if (!launcher || !isAbsolute(launcher))
    throw new Error("Missing trusted Pi Auto controller launcher. Native fallback disabled");
  return { launcher, launchMode: "pi-auto-controller" };
}

export class TuiWorkerTmux {
  readonly executable: string;
  private readonly workerStatusTimeoutMs = WORKER_STATUS_TIMEOUT_MS;
  private groupLaunches = new Map<string, Promise<TuiWorkerManifest>>();
  private groupLaunchUsers = new Map<string, number>();
  private groupLaunchKey(input: TuiWorkerLaunch): string {
    return JSON.stringify([
      input.caller.socketPath,
      input.caller.serverEpoch,
      input.ownerSessionId,
      input.groupId,
    ]);
  }
  constructor(executable = "tmux") {
    if (process.platform !== "linux") throw new Error("Durable native TUI workers are Linux-only");
    this.executable = executable;
  }
  private async run(socket: string, args: string[], preserveOutput = false): Promise<string> {
    let output: string;
    try {
      output = (
        await exec(this.executable, ["-S", socket, ...args], {
          timeout: TMUX_COMMAND_TIMEOUT_MS,
          maxBuffer: 256 * 1024,
          env: { ...process.env, TMUX: undefined, TMUX_PANE: undefined },
        })
      ).stdout;
    } catch (error) {
      // A killed client means the server did not answer in time, not a tmux error.
      if ((error as { killed?: boolean }).killed)
        throw new Error(`Tmux ${args[0]} did not answer within 5 seconds.`, { cause: error });
      throw error;
    }
    return preserveOutput ? output : output.trim();
  }
  async resolveCaller(env: NodeJS.ProcessEnv = process.env): Promise<TuiWorkerPlacement> {
    if (!env.TMUX) return await this.detachedCaller(env);
    if (!/^%[0-9]+$/.test(env.TMUX_PANE ?? ""))
      throw new Error("TUI workers require a calling tmux pane");
    const comma = env.TMUX.lastIndexOf(",");
    const second = env.TMUX.lastIndexOf(",", comma - 1);
    const socket = await realpath(env.TMUX.slice(0, second));
    return await this.locate(socket, env.TMUX_PANE!, randomBytes(32).toString("hex"));
  }
  /**
   * A parent outside tmux, such as Paseo's RPC Pi, places its workers in one detached session
   * on the default tmux server. `tmux attach -t pi-subagents` shows them.
   */
  private async detachedCaller(env: NodeJS.ProcessEnv): Promise<TuiWorkerPlacement> {
    const directory = env.TMUX_TMPDIR || "/tmp";
    const socket = join(directory, `tmux-${process.getuid!()}`, "default");
    // A server started here keeps this environment. Paseo's binding to the parent agent must
    // not reach the workers.
    const serverEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !name.startsWith("PI_PASEO_") && name !== "TMUX" && name !== "TMUX_PANE",
      ),
    );
    let paneId: string;
    try {
      // -L lets tmux create and check its private socket directory.
      paneId = (
        await exec(
          this.executable,
          ["-L", "default", "new-session", "-d", "-P", "-F", "#{pane_id}", "-s", DETACHED_SESSION],
          { timeout: TMUX_COMMAND_TIMEOUT_MS, env: { ...serverEnv, TMUX_TMPDIR: directory } },
        )
      ).stdout.trim();
    } catch (error) {
      if (!/duplicate session/i.test(String(error))) throw error;
      paneId = await this.run(socket, [
        "display-message",
        "-p",
        "-t",
        `=${DETACHED_SESSION}:`,
        "#{pane_id}",
      ]);
    }
    return await this.locate(await realpath(socket), paneId, randomBytes(32).toString("hex"));
  }
  private async epoch(socket: string): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      const reply = await this.run(socket, ["display-message", "-p", "#{pid}"]);
      const pid = Number(reply);
      // Retry missing/malformed replies, never a valid but different server identity.
      if (/^[1-9][0-9]*$/.test(reply) && Number.isSafeInteger(pid))
        return await processIdentity(pid);
      if (attempt >= PANE_REPLY_RETRIES)
        throw new Error(
          "Tmux server did not answer with its process identity. Retry the operation.",
        );
      await pause(PANE_REPLY_RETRY_MS);
    }
  }
  private async locate(
    socketPath: string,
    paneId: string,
    ownershipNonce: string,
  ): Promise<TuiWorkerPlacement> {
    const line = await this.run(socketPath, [
      "display-message",
      "-p",
      "-t",
      paneId,
      "#{session_id}|#{window_id}|#{pane_id}",
    ]);
    if (!line)
      throw new Error(
        `Tmux returned no placement for pane ${paneId}.\nThe tmux server may be overloaded.`,
      );
    const [sessionId, windowId, actualPane] = line.split("|");
    if (!/^\$[0-9]+$/.test(sessionId) || !/^@[0-9]+$/.test(windowId) || actualPane !== paneId)
      throw new Error("Invalid tmux placement");
    return {
      socketPath,
      serverEpoch: await this.epoch(socketPath),
      sessionId,
      windowId,
      paneId,
      ownershipNonce,
    };
  }
  /** Whether the attempt's scope has ended. Its pane only shows it. */
  async inspect(manifest: TuiWorkerManifest): Promise<{ dead: boolean }> {
    return { dead: !(await workerRunning(manifest)) };
  }
  async launch(input: TuiWorkerLaunch): Promise<TuiWorkerManifest> {
    let paneRequested = false;
    let groupKey: string | undefined;
    const protocol = new LaunchCommitProtocol();
    const requestPane = () => {
      if (input.launchAllowed?.() === false) throw new Error("Launch reservation ended");
      paneRequested = true;
    };
    try {
      if (input.assignedGoal) validateManagedGoalAssignment(input.assignedGoal);
      const windowName = input.windowName ?? subagentTmuxName("");
      const paneTitle = input.paneTitle ?? windowName;
      if (
        ![windowName, paneTitle].every(
          (name) =>
            /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && name.trim() === name && name.length <= 32,
        )
      )
        throw new Error("Invalid native TUI display name");
      const controllerLaunch = input.launchMode === "pi-auto-controller";
      if (
        input.parentDisposition === "unavailable" ||
        (controllerLaunch
          ? input.parentDisposition !== "full" ||
            input.assignedGoal?.backend !== "pi-auto" ||
            input.launcher !== process.env.PI_TUI_PI_AUTO_CONTROLLER_LAUNCHER
          : input.parentDisposition === "full" ||
            input.launchMode !== (input.parentDisposition === "guard-only" ? "guard-only" : "none"))
      )
        throw new Error(
          "Worker launcher mode does not match parent authority. Native fallback disabled",
        );
      if (!isAbsolute(input.launcher))
        throw new Error("Worker launcher must be an absolute trusted executable");
      groupKey = this.groupLaunchKey(input);
      this.groupLaunchUsers.set(groupKey, (this.groupLaunchUsers.get(groupKey) ?? 0) + 1);
      const launcher = await realpath(input.launcher);
      if (!launcher.startsWith("/nix/store/"))
        throw new Error("Worker launcher must resolve to immutable Nix store executable");
      await access(launcher, constants.X_OK);
      const cwd = await realpath(input.cwd);
      const worktreeRoot =
        input.worktreeRoot === undefined ? undefined : await realpath(input.worktreeRoot);
      if (input.worktreeRoot !== undefined && worktreeRoot !== resolve(input.worktreeRoot))
        throw new Error("Provisioned worktree root physical identity changed before launch");
      const activityCwd =
        worktreeRoot ??
        (input.activityCwd === undefined || input.activityCwd === input.cwd
          ? cwd
          : await realpath(input.activityCwd));
      if (!pathWithin(activityCwd, cwd))
        throw new Error("Worker launch cwd is outside its trusted effective checkout");
      const store = new TuiWorkerStore(input.directory, true);
      validateWorkerPaths(store.path("control.sock"), store.path("session.jsonl"));
      // Never reuse a committed launch gate or spawn a second Pi for an attempt.
      // Reconnect through the existing manifest instead of retrying launch.
      protocol.authorize("locked");
      await writeFile(store.path("launch.lock"), "allocated\n", { flag: "wx", mode: 0o600 });
      protocol.completed("locked");
      const caller = input.caller;
      if ((await this.epoch(caller.socketPath)) !== caller.serverEpoch)
        throw new Error("Calling tmux server changed");
      const currentCaller = await this.locate(
        caller.socketPath,
        caller.paneId,
        caller.ownershipNonce,
      );
      if (currentCaller.sessionId !== caller.sessionId)
        throw new Error("Calling pane moved before launch");
      const nonce = randomBytes(32).toString("hex");
      const runtimeId = `tui-${randomBytes(12).toString("hex")}`;
      const workerEpoch = randomBytes(16).toString("hex");
      const controlSocket = join(store.directory, "control.sock");
      const sessionFile = join(store.directory, "session.jsonl");
      protocol.authorize("sessionPrepared");
      if (input.resumeSessionFile) {
        await copyFile(input.resumeSessionFile, sessionFile, constants.COPYFILE_EXCL);
        await chmod(sessionFile, 0o600);
      } else {
        // Pi preserves permissions when opening an existing --session path; if
        // left absent, its default create mode may be group/world-readable.
        await writeFile(sessionFile, "", { flag: "wx", mode: 0o600 });
        await initializeWorkerSession(sessionFile, cwd);
      }
      protocol.completed("sessionPrepared");
      const manifestPath = store.path("manifest.json");
      const extension = input.workerExtension ?? workerExtensionPath();
      const piAuto = input.assignedGoal?.backend === "pi-auto";
      let launchCwd = cwd;
      let piAutoWorker: string | undefined;
      let piAutoManifestPath: string | undefined;
      let piAutoStateDirectory: string | undefined;
      let piAutoRepositoryBindings: LaunchCommit["piAutoRepositoryBindings"];
      let argv: string[];
      let systemPromptFile: string | undefined;
      if (input.systemPrompt) {
        systemPromptFile = store.path("system-prompt.txt");
        await writeFile(systemPromptFile, input.systemPrompt, { flag: "wx", mode: 0o600 });
      }
      if (piAuto) {
        const configured = input.assignedGoal!.piAutoWorkerBin;
        if (!configured || !isAbsolute(configured))
          throw new Error("Missing pinned immutable Pi Auto Goal worker executable");
        piAutoWorker = await realpath(configured);
        if (piAutoWorker !== configured || !piAutoWorker.startsWith("/nix/store/"))
          throw new Error("Pi Auto Goal worker must resolve to immutable Nix store executable");
        await access(piAutoWorker, constants.X_OK);
        piAutoStateDirectory = input.piAutoStateDirectory ?? piAutoGoalStateDirectory(cwd);
        if (
          !isAbsolute(piAutoStateDirectory) ||
          resolve(piAutoStateDirectory) !== piAutoStateDirectory ||
          (input.piAutoResumeDraftId !== undefined &&
            !isPiAutoDraftId(input.piAutoResumeDraftId)) ||
          (input.piAutoResumeDraftId !== undefined && !input.piAutoStateDirectory) ||
          (input.piAutoPriorResourceRecordPath !== undefined) !==
            (input.piAutoPriorManifestPath !== undefined) ||
          (input.piAutoResumeDraftId !== undefined &&
            (!input.piAutoPriorResourceRecordPath || !input.piAutoPriorManifestPath)) ||
          (input.piAutoResumeDraftId === undefined &&
            (input.piAutoPriorResourceRecordPath || input.piAutoPriorManifestPath)) ||
          (input.piAutoPriorResourceRecordPath !== undefined &&
            (!isAbsolute(input.piAutoPriorResourceRecordPath) ||
              resolve(input.piAutoPriorResourceRecordPath) !==
                input.piAutoPriorResourceRecordPath)) ||
          (input.piAutoPriorManifestPath !== undefined &&
            (!isAbsolute(input.piAutoPriorManifestPath) ||
              resolve(input.piAutoPriorManifestPath) !== input.piAutoPriorManifestPath))
        )
          throw new Error("Invalid host-pinned Pi Auto Draft continuation");
        const roots = input.piAutoRepositories ?? input.assignedGoal!.repos;
        if (
          !roots?.length ||
          (input.piAutoRepositories !== undefined &&
            JSON.stringify(roots) !== JSON.stringify(input.assignedGoal!.repos))
        )
          throw new Error("Pi Auto Goal repository scope changed from its trusted assignment");
        if (!input.piAutoOriginBindings)
          throw new Error("Pi Auto Goal launch requires host-pinned lifetime origins");
        const currentBindings = await buildPiAutoRepositoryBindings(
          [...roots],
          input.piAutoOriginBindings,
        );
        const resumeBindings = input.piAutoResumeRepositoryBindings;
        if (
          (resumeBindings !== undefined) !== (input.piAutoResumeDraftId !== undefined) ||
          (resumeBindings !== undefined &&
            JSON.stringify(resumeBindings) !== JSON.stringify(currentBindings))
        )
          throw new Error("Unfinalized Pi Auto Draft baseline changed; refusing Resume");
        piAutoRepositoryBindings = resumeBindings ?? currentBindings;
        launchCwd = piAutoRepositoryBindings[0]!.repository;
        piAutoManifestPath = store.path("pi-auto-goal-manifest.json");
        argv = [
          ...(input.launchMode === "pi-auto-controller" ? [launcher] : []),
          piAutoWorker,
          "--goal",
          piAutoManifestPath,
        ];
      } else {
        argv = [launcher, "--session", sessionFile, "--extension", extension];
        // New tasks arrive with their configured model resolved by the router.
        // Legacy resumes without a recorded model must retain Pi's session choice.
        if (input.model) argv.push("--model", input.model);
        if (systemPromptFile) argv.push("--append-system-prompt", systemPromptFile);
        if (input.tools)
          argv.push(
            "--tools",
            [
              ...new Set([
                ...input.tools,
                "notify_parent",
                "task_outcome",
                "request_guidance",
                "guidance",
              ]),
            ].join(","),
          );
      }
      // Fresh child-local authority is supplied by immutable launcher. Never reuse
      // parent's relay capability or accidentally inherit full supervisor markers.
      const stateEnvironment = workerStateEnvironment();
      const remove = [
        ...stateEnvironment.remove,
        "AGENTSH_PERMISSION_GATE_SOCKET",
        "PI_SUBAGENT_PERMISSION_SOCKET",
        "PI_SUBAGENT_PERMISSION_TOKEN",
        "PI_SUBAGENT_OUTCOME_PATH",
        "AGENTSH_SESSION_SUPERVISOR",
        "AGENTSH_CHILD_CAPABILITY",
        "AGENTSH_APPROVAL_UI_SOCKET",
        "PI_AGENTSH_ENABLE",
        "PI_AGENTSH_MOCK_SUPERVISOR",
        "PI_SUPERVISED",
        "PI_AUTO",
        "PI_AGENTSH_REMOTE",
        "PI_AGENTSH_READ_MODE",
        "PI_SESSION_ROUTING_FILE",
        "PI_SESSION_ROUTING_OWNER_SESSION",
        "PI_DEDICATED_GOAL_BINDING",
      ];
      const routing = input.routingEnvironment ?? {};
      if (
        Object.keys(routing).some(
          (key) => !["PI_SESSION_ROUTING_FILE", "PI_SESSION_ROUTING_OWNER_SESSION"].includes(key),
        )
      )
        throw new Error("Invalid private routing environment");
      const identityEnv: Record<string, string> = {
        ...guidanceLaunchEnvironment({
          ownerSessionId: input.ownerSessionId,
          taskId: input.taskId,
          childId: input.childId,
          attempt: input.attempt,
          workerEpoch,
          ...(input.assignedGoal ? { goalId: input.assignedGoal.entryId } : {}),
        }),
        // Use caller state roots, not values retained by the tmux server.
        ...stateEnvironment.forward,
        // Lets this worker's prompts reach the main session instead of its unwatched pane.
        ...rootPromptEnvironment(),
        ...routing,
        ...(piAutoStateDirectory ? { PI_AUTO_STATE_DIR: piAutoStateDirectory } : {}),
        ...(piAuto ? piAutoGoalHostConfigurationEnvironment(cwd) : {}),
        [TUI_WORKER_MANIFEST_ENV]: manifestPath,
        PI_TUI_WORKER_LAUNCH_MODE: input.launchMode,
        PI_TUI_WORKER_LAUNCHER: launcher,
        ...(!piAuto ? { PI_SUBAGENT_ID: input.childId } : {}),
        PI_DEDICATED_GOAL_CHILD: input.assignedGoal ? "1" : "0",
        PI_SUBAGENT_CANONICAL_NAMES: input.displayName ? "1" : "",
        PI_SUBAGENT_NAME_WINDOW: input.nameWindow === false ? "0" : "1",
        PI_SUBAGENT_NAME:
          input.displayName ??
          paneTitle.replace(/^agt-/, "").replace(/-/g, " ").split(/\s+/).slice(0, 4).join(" "),
      };
      const identity = { ...input, runtimeId, controlSocket };
      for (const [key, name] of Object.entries(TUI_WORKER_DISCOVERY_ENV)) {
        if (piAuto && key === "childId") continue;
        identityEnv[name] = String(identity[key as keyof typeof identity]);
      }
      if (piAuto)
        remove.push(
          "PI_SUBAGENT_ID",
          TUI_WORKER_DISCOVERY_ENV.childId,
          "PI_AUTO_STATE_DIR",
          "AGENTSH_CONFIG",
        );
      // A pane inherits the tmux server's environment, which may carry Paseo's binding to
      // another agent. Workers bind to their own.
      remove.push(...PASEO_BINDING_ENV);
      const command = [
        "env",
        ...remove.flatMap((name) => ["-u", name]),
        ...Object.entries(identityEnv).map(([k, v]) => `${k}=${v}`),
        ...argv,
      ]
        .map(quote)
        .join(" ");
      const gate = store.path("launch-ready");
      // No Pi executes until its manifest and pane ownership are committed. Parent
      // death before commit leaves a bounded, non-executing launch shell.
      // The marker is part of tmux's initial pane_start_command, unlike options
      // written after new-window. Paseo can classify the gate shell before Pi imports.
      const intentPath = store.path("launch-intent.json");
      const marker = `${Buffer.from(intentPath).toString("base64url")}.${nonce}`;
      const abort = store.path("launch-abort");
      const shell = launchGateShell({
        marker,
        unit: workerUnit({ workerEpoch }),
        ready: gate,
        abort,
        ownerLock: ownerLockPath(resolve(store.directory, "..", ".."), input.ownerSessionId),
        command,
      });
      protocol.authorize("intentSaved");
      atomicPrivateJson(intentPath, {
        schemaVersion: 1,
        launchToken: nonce,
        command: shell,
        groupId: input.groupId,
        childId: input.childId,
        nonce,
        runtimeId,
        socketPath: caller.socketPath,
        serverEpoch: caller.serverEpoch,
        workerEpoch,
        // Paseo's tmux topology reads these to show the gate pane before its manifest exists.
        ownerPid: process.pid,
        ownerToken: await processIdentity(process.pid),
        presentation: input.foreground ? "foreground-staged" : "background",
      });
      protocol.completed("intentSaved");
      try {
        const manifest = await this.commitGroupLaunch(
          input,
          {
            protocol,
            caller,
            store,
            gate,
            shell,
            cwd: launchCwd,
            piAutoWorker,
            piAutoManifestPath,
            systemPromptFile,
            piAutoStateDirectory,
            piAutoRepositoryBindings,
            nonce,
            runtimeId,
            workerEpoch,
            controlSocket,
            sessionFile,
            windowName,
            paneTitle,
            activityCwd,
          },
          requestPane,
        );
        if (input.assignedGoal)
          atomicPrivateJson(store.path("goal-settings.json"), {
            rpc: { enabled: false },
            ...input.assignedGoal.policy,
          });
        protocol.authorize("nameClaimed");
        if (input.displayName)
          await new TaskNameStore(input.directory, manifest).claim(input.displayName);
        protocol.completed("nameClaimed");
        if (input.launchAllowed?.() === false) throw new Error("Launch reservation ended");
        await this.scopeStarted(manifest);
        protocol.authorize("gateReleased");
        await writeFile(gate, "ready\n", { flag: "wx", mode: 0o600 });
        protocol.completed("gateReleased");
        return manifest;
      } catch (error) {
        // Release the gate shell now instead of leaving it to wait for the ceiling.
        await writeFile(abort, "abort\n", { mode: 0o600 }).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      const failureKind = protocol.failed({
        processRequested: paneRequested,
        exclusiveConflict: (error as NodeJS.ErrnoException)?.code === "EEXIST",
      });
      if (failureKind === "beforeProcess") throw new LaunchFailedBeforeProcess(error);
      throw error;
    } finally {
      if (groupKey) {
        const users = this.groupLaunchUsers.get(groupKey)! - 1;
        if (users) this.groupLaunchUsers.set(groupKey, users);
        else {
          this.groupLaunchUsers.delete(groupKey);
          this.groupLaunches.delete(groupKey);
        }
      }
    }
  }
  /** Only allocation and publication share a group queue. Readiness never holds it. */
  private async commitGroupLaunch(
    input: TuiWorkerLaunch,
    launch: LaunchCommit,
    requestPane: () => void,
  ): Promise<TuiWorkerManifest> {
    const key = this.groupLaunchKey(input);
    const prior = this.groupLaunches.get(key);
    const flight = Promise.resolve(prior)
      .catch(() => undefined)
      .then((manifest) =>
        this.commitLaunch(
          {
            ...input,
            groupWindowId: manifest?.placement?.windowId ?? input.groupWindowId,
          },
          launch,
          requestPane,
        ),
      );
    this.groupLaunches.set(key, flight);
    try {
      return await flight;
    } finally {
      // A sibling may still be preparing outside the allocation queue. Keep its window hint.
      if (!this.groupLaunchUsers.has(key) && this.groupLaunches.get(key) === flight)
        this.groupLaunches.delete(key);
    }
  }
  private async commitLaunch(
    input: TuiWorkerLaunch,
    launch: LaunchCommit,
    requestPane: () => void,
  ) {
    const { caller, store, gate, shell, cwd, nonce, runtimeId, workerEpoch } = launch;
    const {
      controlSocket,
      sessionFile,
      windowName,
      paneTitle,
      activityCwd,
      piAutoWorker,
      piAutoManifestPath,
      piAutoStateDirectory,
      piAutoRepositoryBindings,
    } = launch;
    let paneId: string;
    const format = "#{pane_id} #{pane_pid}";
    launch.protocol.authorize("processCreated");
    let groupWindowId = input.groupWindowId;
    if (groupWindowId) {
      if (!/^@[0-9]+$/.test(groupWindowId)) throw new Error("Invalid group window");
      const group = await this.run(caller.socketPath, [
        "show-option",
        "-wqv",
        "-t",
        groupWindowId,
        GROUP,
      ]).catch(() => "");
      // A failed sibling may have lost its window. Never join an unverified one.
      if (group !== input.groupId) groupWindowId = undefined;
    }
    if (groupWindowId) {
      requestPane();
      paneId = await this.run(caller.socketPath, [
        "split-window",
        "-P",
        "-F",
        format,
        "-t",
        groupWindowId,
        "-c",
        cwd,
        shell,
        ";",
        "last-pane",
        "-t",
        groupWindowId,
      ]);
    } else if (input.foreground) {
      const occupied = new Set(
        (await this.run(caller.socketPath, ["list-sessions", "-F", "#{session_name}"])).split("\n"),
      );
      paneId = "";
      for (let tries = 0; tries < 1000; tries++) {
        const sessionName = subagentTmuxAlias(
          input.displayName ?? paneTitle.replace(/^agt-/, "").replace(/-/g, " "),
          occupied,
        );
        try {
          requestPane();
          paneId = await this.run(caller.socketPath, [
            "new-session",
            "-d",
            "-P",
            "-F",
            format,
            "-s",
            sessionName,
            "-n",
            windowName,
            "-c",
            cwd,
            "-x",
            "120",
            "-y",
            "35",
            shell,
          ]);
          break;
        } catch (error) {
          if (!/duplicate session/i.test(String(error))) throw error;
          occupied.add(sessionName); // Atomic tmux creation resolves cross-parent races.
        }
      }
      if (!paneId) throw new Error("Tmux readable session alias collisions exhausted");
    } else {
      const temporaryName = `pi-launch-${nonce}`;
      const target = `${caller.sessionId}:${temporaryName}`;
      requestPane();
      paneId = await this.run(caller.socketPath, [
        "new-window",
        "-d",
        "-P",
        "-F",
        format,
        "-t",
        `${caller.sessionId}:`,
        "-n",
        temporaryName,
        "-c",
        cwd,
        shell,
        ";",
        "rename-window",
        "-t",
        target,
        windowName,
      ]);
    }
    launch.protocol.completed("processCreated");
    const [createdPaneId, createdPid] = paneId.split(" ");
    paneId = createdPaneId;
    if (!/^%[0-9]+$/.test(paneId)) throw new Error("Invalid launched pane identity");
    const panePid = Number(createdPid);
    if (!Number.isSafeInteger(panePid) || panePid < 1)
      throw new Error("Invalid launched process identity");
    const placement = await this.locate(caller.socketPath, paneId, nonce);
    if (placement.serverEpoch !== caller.serverEpoch)
      throw new Error("Tmux server changed during worker launch");
    // Paseo's tmux topology matches the pane process to the manifest by these.
    const paneProcessToken = await processIdentity(panePid);
    atomicPrivateJson(store.path("launch-pane.json"), placement);
    // Freeze only newly allocated presentation; never rename joined/live windows.
    if (!groupWindowId) {
      await this.run(caller.socketPath, [
        "set-option",
        "-w",
        "-t",
        placement.windowId,
        "automatic-rename",
        "off",
      ]);
      await this.run(caller.socketPath, [
        "set-option",
        "-w",
        "-t",
        placement.windowId,
        "allow-rename",
        "off",
      ]);
    }
    await this.run(caller.socketPath, ["set-option", "-p", "-t", paneId, "allow-set-title", "off"]);
    await this.run(caller.socketPath, ["select-pane", "-t", paneId, "-T", paneTitle]);
    // Ownership is pane-local; remain-on-exit is local, never a server option.
    await this.run(caller.socketPath, ["set-option", "-p", "-t", paneId, NONCE, nonce]);
    await this.run(caller.socketPath, ["set-option", "-p", "-t", paneId, GROUP, input.groupId]);
    await this.run(caller.socketPath, [
      "set-option",
      "-w",
      "-t",
      placement.windowId,
      GROUP,
      input.groupId,
    ]);
    await this.run(caller.socketPath, ["set-option", "-p", "-t", paneId, "remain-on-exit", "on"]);
    await this.run(caller.socketPath, ["select-layout", "-t", placement.windowId, "tiled"]);
    await this.run(caller.socketPath, [
      "set-option",
      "-w",
      "-t",
      placement.windowId,
      "@pi_infrastructure",
      input.foreground ? "1" : "0",
    ]);
    if (input.foreground)
      await this.run(caller.socketPath, [
        "set-option",
        "-t",
        placement.sessionId,
        "@pi_infrastructure",
        "1",
      ]);
    const m: TuiWorkerManifest = {
      protocol: 1,
      ownerSessionId: input.ownerSessionId,
      taskId: input.taskId,
      groupId: input.groupId,
      childId: input.childId,
      attempt: input.attempt,
      runtimeId,
      workerEpoch,
      controlSocket,
      controlToken: randomBytes(32).toString("hex"),
      sessionFile,
      placement,
      panePid,
      paneProcessToken,
      presentation: input.foreground ? "foreground-staged" : "background",
      execution: "tmux",
      launchMode: input.launchMode,
      acceptance: input.acceptance ?? [],
      verification: input.verification,
      tools: input.tools,
      ...(input.assignedGoal ? { assignedGoal: input.assignedGoal } : {}),
      cleanupWorktreesOnReap: input.cleanupWorktreesOnReap === true,
      automaticWorktrees: input.automaticWorktrees === true,
      ...(input.worktreeIdentity ? { worktreeIdentity: input.worktreeIdentity } : {}),
      activityCwd,
      ...(input.operatorCapabilityHash
        ? { operatorCapabilityHash: input.operatorCapabilityHash }
        : {}),
    };
    if (piAutoWorker && piAutoManifestPath && piAutoStateDirectory && piAutoRepositoryBindings)
      m.piAutoGoal = {
        workerExecutable: piAutoWorker,
        manifestPath: piAutoManifestPath,
        stateDirectory: piAutoStateDirectory,
        resourceRecordVersion: 1,
        resourceRecordPath: store.path("pi-auto-goal-resources.json"),
        ...(input.piAutoResumeDraftId
          ? {
              resumeDraftId: input.piAutoResumeDraftId,
              priorResourceRecordPath: input.piAutoPriorResourceRecordPath,
              priorManifestPath: input.piAutoPriorManifestPath,
            }
          : {}),
        ...(input.piAutoOriginBindings ? { originBindings: input.piAutoOriginBindings } : {}),
        repositoryBindings: piAutoRepositoryBindings,
      };
    const piAutoManifest =
      piAutoWorker && piAutoManifestPath && piAutoRepositoryBindings
        ? {
            schema_version: 1,
            binding: managedGoalBinding(m),
            model: input.model ?? "",
            tools: [
              ...new Set([
                ...(input.tools ?? input.assignedGoal?.goalTools ?? []),
                ...WORKER_CONTROL_TOOLS,
              ]),
            ],
            repos: piAutoRepositoryBindings.map((repo) => repo.repository),
            session_file: sessionFile,
            ...(launch.systemPromptFile ? { system_prompt_file: launch.systemPromptFile } : {}),
            receipt_path: store.path("pi-auto-goal-receipt.json"),
            ...(input.piAutoResumeDraftId ? { resume_draft_id: input.piAutoResumeDraftId } : {}),
          }
        : undefined;
    if (piAutoManifest) {
      // Reject incompatible payloads before either manifest is published or Pi's gate opens.
      privateJsonBytes(m, MAX_PI_AUTO_GOAL_STATE_BYTES);
      privateJsonBytes(piAutoManifest, MAX_PI_AUTO_GOAL_STATE_BYTES);
    }
    launch.protocol.authorize("manifestSaved");
    store.writeManifest(m);
    if (piAutoManifest && piAutoManifestPath)
      atomicPrivateJson(piAutoManifestPath, piAutoManifest, MAX_PI_AUTO_GOAL_STATE_BYTES);
    launch.protocol.completed("manifestSaved");
    return m;
  }
  async rename(manifest: TuiWorkerManifest, alias: string, nameWindow = true): Promise<void> {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(alias) || alias.length > 40)
      throw new Error("Invalid canonical tmux alias");
    const target = structuredClone(manifest);
    const key = JSON.stringify([
      target.ownerSessionId,
      target.taskId,
      target.groupId,
      target.childId,
      target.attempt,
      target.runtimeId,
      target.workerEpoch,
    ]);
    const previous = aliasQueues.get(key) ?? Promise.resolve();
    const operation = previous
      .catch(() => {})
      .then(() => this.applyAlias(target, alias, nameWindow));
    aliasQueues.set(key, operation);
    const clear = () => {
      if (aliasQueues.get(key) === operation) aliasQueues.delete(key);
    };
    void operation.then(clear, clear);
    return operation;
  }
  private async applyAlias(
    manifest: TuiWorkerManifest,
    alias: string,
    nameWindow: boolean,
  ): Promise<void> {
    // Locate after prior work settles: never reuse an earlier placement snapshot.
    if ((await this.inspect(manifest)).dead)
      throw new Error("Cannot rename stale worker placement");
    const p = await this.currentPlacement(manifest);
    await this.run(p.socketPath, ["select-pane", "-t", p.paneId, "-T", alias]);
    const ownedWindow =
      nameWindow &&
      (await this.run(p.socketPath, ["show-option", "-wqv", "-t", p.windowId, GROUP])) ===
        manifest.groupId;
    if (ownedWindow) await this.run(p.socketPath, ["rename-window", "-t", p.windowId, alias]);
    if (
      ownedWindow &&
      manifest.presentation === "foreground-staged" &&
      p.sessionId === manifest.placement.sessionId &&
      (await this.run(p.socketPath, [
        "show-option",
        "-qv",
        "-t",
        p.sessionId,
        "@pi_infrastructure",
      ])) === "1"
    ) {
      const names = (
        await this.run(p.socketPath, ["list-sessions", "-F", "#{session_id}|#{session_name}"])
      )
        .split("\n")
        .filter((line) => !line.startsWith(`${p.sessionId}|`))
        .map((line) => line.slice(line.indexOf("|") + 1));
      await this.run(p.socketPath, [
        "rename-session",
        "-t",
        p.sessionId,
        subagentTmuxAlias(alias, names),
      ]);
    }
  }
  /** Where the worker's pane is now. Pane IDs are unique only within one tmux server. */
  private async currentPlacement(manifest: TuiWorkerManifest): Promise<TuiWorkerPlacement> {
    const p = manifest.placement;
    const current = await this.locate(p.socketPath, p.paneId, p.ownershipNonce);
    if (current.serverEpoch !== p.serverEpoch) throw new Error("Tmux server identity changed");
    return current;
  }
  /**
   * Removes a worker's pane once its scope has ended. A closed pane or an exited tmux server
   * has removed it already. Pane IDs restart with a new server, so only this worker's nonce
   * marks its own pane.
   */
  private async removePane(placement: TuiWorkerPlacement): Promise<void> {
    try {
      await this.run(placement.socketPath, [
        "if-shell",
        "-F",
        "-t",
        placement.paneId,
        `#{==:#{${NONCE}},${placement.ownershipNonce}}`,
        `kill-pane -t ${placement.paneId}`,
      ]);
    } catch (error) {
      if (TMUX_SERVER_GONE.test(String(error)) || /can't find pane:/.test(String(error))) return;
      throw error;
    }
  }
  /** The pane's exit status, a diagnosis only. */
  private async startupExitDetails(
    manifest: TuiWorkerManifest,
  ): Promise<{ exitStatus?: number; exitSignal?: number }> {
    const p = await this.currentPlacement(manifest);
    const result = await this.run(p.socketPath, [
      "display-message",
      "-p",
      "-t",
      p.paneId,
      "#{pane_dead_status}|#{pane_dead_signal}",
    ]);
    const [rawStatus, rawSignal] = result.split("|");
    const status = /^\d{1,3}$/.test(rawStatus ?? "") ? Number(rawStatus) : undefined;
    const signal = /^\d{1,3}$/.test(rawSignal ?? "") ? Number(rawSignal) : undefined;
    return {
      ...(status !== undefined && status <= 255 ? { exitStatus: status } : {}),
      ...(signal !== undefined && signal > 0 && signal <= 255 ? { exitSignal: signal } : {}),
    };
  }
  /** The gate signals once it runs inside the attempt's scope, so the scope can be queried. */
  private async scopeStarted(manifest: TuiWorkerManifest): Promise<void> {
    await this.run(manifest.placement.socketPath, ["wait-for", workerUnit(manifest)]).catch(
      (error) => {
        throw new Error(
          "The worker's systemd scope did not start. Native workers need a systemd user manager.",
          { cause: error },
        );
      },
    );
  }
  async waitReady(manifest: TuiWorkerManifest, timeoutMs = 30_000): Promise<void> {
    let state: LaunchState = { stage: "gateReleased" };
    const apply = (event: LaunchEvent) => {
      const result = launchStep(state, event);
      if (!result.ok) throw new Error(result.reason);
      state = result.state;
      return state.readiness!;
    };
    let ready = apply({ type: "readyBegin", now: Date.now(), timeoutMs });
    for (;;) {
      switch (ready.phase) {
        case "status": {
          const status = await this.startupStatus(manifest, ready.statusTimeoutMs!);
          ready = apply({ type: "readyStatus", ...status });
          break;
        }
        case "poll": {
          const reportedReady = ready.reportedReady || workerReportedReady(manifest);
          ready = apply({ type: "readyPoll", now: Date.now(), reportedReady });
          break;
        }
        case "inspect": {
          const { dead } = await this.inspect(manifest);
          ready = apply({ type: "readyInspected", now: Date.now(), dead });
          if (ready.phase === "exited") await this.failExitedStartup(manifest, apply);
          break;
        }
        case "pause":
          await pause(50);
          ready = apply({ type: "readyPaused" });
          break;
        case "ready":
          return;
        case "timeout":
          await this.failStartupTimeout(manifest, ready, apply);
          return;
        case "exited":
          throw new Error("Worker exited before control became ready");
      }
    }
  }
  /** One status call. Each try waits longer, since a loaded worker answers slowly. */
  private async startupStatus(manifest: TuiWorkerManifest, timeoutMs: number) {
    try {
      const status = await callTuiWorker(manifest, { operation: "status" }, { timeoutMs });
      if (isRetainedWorkerStatus(status))
        return { answered: false, statusOk: false, readyForPrompts: false };
      return {
        answered: true,
        statusOk: status.ok,
        readyForPrompts: (status.data as { readyForPrompts?: boolean })?.readyForPrompts === true,
      };
    } catch {
      return { answered: false, statusOk: false, readyForPrompts: false };
    }
  }
  private async failExitedStartup(
    manifest: TuiWorkerManifest,
    apply: (event: LaunchEvent) => Readiness,
  ): Promise<never> {
    const exit = await this.startupExitDetails(manifest);
    const reason = apply({ type: "readyExitDiagnosed", ...exit }).exitReason!;
    const presentation =
      manifest.presentation === "foreground-staged" || manifest.presentation === "background"
        ? manifest.presentation
        : "unknown";
    const failurePath = new TuiWorkerStore(dirname(manifest.sessionFile)).path(
      "startup-failure.json",
    );
    let startupError: string | undefined;
    try {
      const failure = readPrivateJson(failurePath) as { workerEpoch?: unknown; error?: unknown };
      if (
        failure.workerEpoch === manifest.workerEpoch &&
        typeof failure.error === "string" &&
        failure.error.trim() &&
        Buffer.byteLength(failure.error) <= 2048
      )
        startupError = failure.error;
    } catch {
      // Missing, unsafe or stale diagnostics never authorize startup or mask exit evidence.
    }
    atomicPrivateJson(failurePath, {
      workerEpoch: /^[a-z0-9-]{1,64}$/i.test(manifest.workerEpoch)
        ? manifest.workerEpoch
        : "unknown",
      reason,
      ...(startupError ? { error: startupError } : {}),
      ...(exit.exitStatus !== undefined ? { exitStatus: exit.exitStatus } : {}),
      ...(exit.exitSignal !== undefined ? { exitSignal: exit.exitSignal } : {}),
      launch: {
        execution: "tmux",
        presentation,
        launchMode:
          manifest.launchMode === "guard-only" ||
          manifest.launchMode === "none" ||
          manifest.launchMode === "pi-auto-controller"
            ? manifest.launchMode
            : "unknown",
      },
      at: new Date().toISOString(),
    });
    const detail = exit.exitSignal
      ? `signal ${exit.exitSignal}`
      : `status ${exit.exitStatus ?? "unknown"}`;
    if (startupError) throw new Error(`Worker failed before control became ready. ${startupError}`);
    throw new Error(`Worker exited before control became ready with ${detail}.`);
  }
  /** Records which startup condition was never met, then fails the launch. */
  private async failStartupTimeout(
    manifest: TuiWorkerManifest,
    probe: Readiness,
    apply: (event: LaunchEvent) => Readiness,
  ) {
    // Preserve a bounded diagnosis, never terminal contents (which may contain credentials).
    const p = await this.currentPlacement(manifest);
    const pane = await this.run(p.socketPath, ["capture-pane", "-p", "-S", "-80", "-t", p.paneId]);
    const trustPrompt = /Trust project folder\?/.test(pane);
    const reason = apply({ type: "readyTimeoutDiagnosed", trustPrompt }).timeoutReason!;
    atomicPrivateJson(
      new TuiWorkerStore(dirname(manifest.sessionFile)).path("startup-failure.json"),
      {
        workerEpoch: manifest.workerEpoch,
        reason,
        statusTries: probe.tries,
        reportedReady: probe.reportedReady,
        at: new Date().toISOString(),
      },
    );
    throw new Error(
      `Worker startup timed out (${reason}).\n${STARTUP_TIMEOUT_DETAIL[reason]}\n` +
        "Launch artifacts were retained.",
    );
  }
  /** Read only a stop receipt that matches this retained manifest identity. */
  readForceStopProof(manifest: TuiWorkerManifest): TuiWorkerStopProof | undefined {
    const store = new TuiWorkerStore(dirname(manifest.sessionFile));
    try {
      const proof = readPrivateJson(store.path(FORCE_STOP_PROOF_FILE));
      if (!forceStopProofMatches(manifest, proof))
        throw new Error("Recorded worker stop proof does not match the retained pane identity");
      return proof;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
  /** Stops the attempt's whole process tree and records that it was stopped by force. */
  async forceStop(manifest: TuiWorkerManifest): Promise<TuiWorkerStopProof> {
    await stopWorkerScope(manifest);
    const stopped: TuiWorkerStopProof = {
      workerEpoch: manifest.workerEpoch,
      paneId: manifest.placement.paneId,
      stoppedAt: new Date().toISOString(),
    };
    atomicPrivateJson(
      new TuiWorkerStore(dirname(manifest.sessionFile)).path(FORCE_STOP_PROOF_FILE),
      stopped,
    );
    return stopped;
  }
  /** Stops a failed launch before its receipt is read, and removes its pane. */
  async stopFailedStartup(manifest: TuiWorkerManifest) {
    await stopWorkerScope(manifest);
    await this.removePane(manifest.placement);
  }
  /** Stops a launch that never wrote its manifest. Its intent names the attempt's scope. */
  async stopUncommittedStartup(directory: string): Promise<void> {
    const store = new TuiWorkerStore(directory);
    await readdir(directory);
    let intent: { workerEpoch?: unknown };
    try {
      intent = readPrivateJson(store.path("launch-intent.json")) as typeof intent;
    } catch (error) {
      // The intent is a durable fence before every pane request. Without it no pane exists.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    await writeFile(store.path("launch-abort"), "abort\n", { mode: 0o600 });
    if (typeof intent.workerEpoch !== "string" || !/^[a-f0-9]{32}$/.test(intent.workerEpoch))
      throw new Error("Launch intent names no worker scope");
    await stopWorkerScope({ workerEpoch: intent.workerEpoch });
    let pane: TuiWorkerPlacement | undefined;
    try {
      pane = readPrivateJson(store.path("launch-pane.json")) as TuiWorkerPlacement;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (pane) await this.removePane(pane);
  }
  /** Move the entire staged group window, including its local background jobs. */
  async promote(
    manifests: TuiWorkerManifest[],
    target: TuiWorkerPlacement,
  ): Promise<TuiWorkerManifest[]> {
    if (!manifests.length) throw new Error("No workers to promote");
    const firstManifest = manifests[0]!;
    const firstPlacement = firstManifest.placement;
    if (
      target.socketPath !== firstPlacement.socketPath ||
      target.serverEpoch !== firstPlacement.serverEpoch
    )
      throw new Error("Promotion must use the same tmux server");
    for (const manifest of manifests) {
      const current = await this.currentPlacement(manifest);
      if (
        current.windowId !== firstPlacement.windowId ||
        manifest.groupId !== firstManifest.groupId
      )
        throw new Error("Promotion requires one group window");
    }
    const childPanes = (
      await this.run(target.socketPath, [
        "list-panes",
        "-t",
        firstPlacement.windowId,
        "-F",
        `#{pane_id}|#{${NONCE}}`,
      ])
    )
      .split("\n")
      .filter((line) => line.split("|")[1])
      .map((line) => line.split("|")[0]);
    if (
      childPanes.some((pane) => !manifests.some((manifest) => manifest.placement.paneId === pane))
    )
      throw new Error("Promotion requires every worker manifest in the staged group window");
    if (!/^\$[0-9]+$/.test(target.sessionId)) throw new Error("Invalid target session");
    // Durable lifetime transfer precedes the UI move: parent death in the gap
    // leaves a recoverable staged durable worker, never a killed promoted task.
    for (const manifest of manifests) {
      new TuiWorkerStore(dirname(manifest.sessionFile)).writeManifest({
        ...manifest,
        presentation: "background",
        execution: "tmux",
      });
    }
    if (firstPlacement.sessionId !== target.sessionId)
      await this.run(target.socketPath, [
        "move-window",
        "-d",
        "-s",
        firstPlacement.windowId,
        "-t",
        `${target.sessionId}:`,
      ]);
    await this.run(target.socketPath, [
      "set-option",
      "-w",
      "-t",
      firstPlacement.windowId,
      "@pi_infrastructure",
      "0",
    ]);
    const promoted: TuiWorkerManifest[] = [];
    for (const manifest of manifests) {
      const placement = await this.currentPlacement(manifest);
      // Launcher updates discovery even if an observer disconnects mid-promotion.
      // Worker independently validates that the live pane identity is preserved.
      const next: TuiWorkerManifest = {
        ...manifest,
        placement,
        presentation: "background",
        execution: "tmux",
      };
      const store = new TuiWorkerStore(dirname(manifest.sessionFile));
      store.writeManifest(next);
      if (!(await this.inspect(manifest)).dead) {
        const response = await callTuiWorker(
          manifest,
          { operation: "promote", placement },
          { requestId: `promote:${target.sessionId.slice(1)}` },
        );
        if (!response.ok) throw new Error(`Worker promotion control failed: ${response.code}`);
      }
      promoted.push(next);
    }
    return promoted;
  }
  private async jobManager(): Promise<BackgroundJobManager> {
    const root = join(getAgentDir(), "state", "background-jobs-v1");
    const key = createHash("sha256").update(root).digest("hex").slice(0, 16);
    const suffix = `pi-bg-${process.getuid?.() ?? process.pid}-${key}`;
    const configured = process.env.XDG_RUNTIME_DIR;
    const preferred = configured && isAbsolute(configured) ? configured : "/tmp";
    const candidate = join(preferred, suffix);
    const runtime =
      Buffer.byteLength(join(candidate, "tmux.sock")) <= 100 ? candidate : join("/tmp", suffix);
    const store = new JobStore(root, runtime);
    await store.initialize();
    const tmux = await resolveExecutable("tmux");
    const runner = fileURLToPath(new URL("../background-job/runner.mjs", import.meta.url));
    const backend = new SystemdBackend(store, tmux, process.execPath, runner);
    return new BackgroundJobManager(store, backend);
  }

  /** Called only after inspection proves this worker dead. Its retained output is not reaped. */
  async cancelDeadJobs(manifest: Pick<TuiWorkerManifest, "sessionFile">): Promise<void> {
    // Without a session header, a proven-dead worker could not have registered jobs.
    const sessionId = await workerJobSessionId(manifest.sessionFile, true, true);
    if (!sessionId) return;
    await runningWorkerJobs(manifest.sessionFile, true);
    await (await this.jobManager()).cancelDeadSession(sessionId);
  }

  private async cancelDeadJobsWithAdoptedCleanup(
    manifest: Pick<TuiWorkerManifest, "sessionFile">,
    confirm: NonNullable<
      Parameters<BackgroundJobManager["cancelDeadSessionWithAdoptedCleanup"]>[1]
    >,
  ): Promise<void> {
    await runningWorkerJobs(manifest.sessionFile, true);
    const sessionId = await workerJobSessionId(manifest.sessionFile, true, true);
    if (!sessionId) return;
    await (await this.jobManager()).cancelDeadSessionWithAdoptedCleanup(sessionId, confirm);
  }

  private async reapDeadJobsWithAdoptedCleanup(
    manifest: TuiWorkerManifest,
    confirmAdoptedCleanup?: NonNullable<
      Parameters<BackgroundJobManager["cancelDeadSessionWithAdoptedCleanup"]>[1]
    >,
  ): Promise<void> {
    if (confirmAdoptedCleanup)
      await this.cancelDeadJobsWithAdoptedCleanup(manifest, confirmAdoptedCleanup);
    await this.reapDeadJobs(manifest);
  }

  private async reapDeadJobs(manifest: TuiWorkerManifest): Promise<void> {
    await runningWorkerJobs(manifest.sessionFile, true);
    const sessionId = await workerJobSessionId(manifest.sessionFile, true);
    if (!sessionId) return;
    const store = new TuiWorkerStore(dirname(manifest.sessionFile));
    const service = await this.jobManager();
    const watches = new WatchManager(service, sessionId);
    await new JobStore(join(watches.root, "lock-state")).withLock(async (assertOwned) => {
      // Cancel only after the manager proves this exact session's process owners dead.
      await service.cancelDeadSession(sessionId);
      const runnerEvidence = await watches.ownerRunnerEvidenceLocked();
      await watches.beginOwnerSettlementLocked("dead-owner-reap", assertOwned, runnerEvidence);
      await assertOwned();
      await watches.preserveOwnerOutputLocked();
      await watches.settleOwnerLocked("dead-owner-reap", assertOwned);
      await assertOwned();
      await service.reapDeadSession(sessionId, async (report) => {
        // Retain every pass separately, including a partial cleanup retried after a crash.
        const artifact = store.artifact("job-cleanup", store.readState().sequence, {
          workerEpoch: manifest.workerEpoch,
          report,
        });
        atomicPrivateJson(store.path("dead-job-cleanup.json"), {
          workerEpoch: manifest.workerEpoch,
          artifact,
        });
      });
      await watches.finishOwnerSettlementLocked(assertOwned);
    });
  }

  async reap(
    manifest: TuiWorkerManifest,
    timeoutMs = verificationBudget(manifest),
    options: {
      force?: true;
      reason?: string;
      automatic?: true;
      beforeRemove?: () => Promise<void>;
      confirmAdoptedCleanup?: (
        records: Array<{ id: string; kind: "pane" | "observed" }>,
      ) => Promise<boolean>;
      onVerifiedStop?: (proof: TuiWorkerStopProof) => Promise<void>;
      requestId?: string;
      onRequestId?: (requestId: string) => void | Promise<void>;
      onCleanupReceipt?: (
        response: Awaited<ReturnType<typeof callTuiWorker>>,
      ) => void | Promise<void>;
    } = {},
  ): Promise<TuiWorkerStopProof | undefined> {
    const store = new TuiWorkerStore(dirname(manifest.sessionFile));
    const placement = manifest.placement;
    // A finished reap is idempotent. No other pane is sought by name.
    try {
      const tombstone = readPrivateJson(store.path("reaped.json")) as {
        workerEpoch?: string;
        paneId?: string;
      };
      if (tombstone.workerEpoch !== manifest.workerEpoch || tombstone.paneId !== placement.paneId)
        throw new Error("Reap tombstone identity mismatch");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    let forceStopProof: TuiWorkerStopProof | undefined;
    if (this.readForceStopProof(manifest)) {
      forceStopProof = await this.forceStop(manifest);
      await options.onVerifiedStop?.(forceStopProof);
    }
    const verifyCleanup = () => {
      const state = store.readState();
      if (
        !state.sealed ||
        !state.reapReservation ||
        state.jobCleanup?.workerEpoch !== manifest.workerEpoch ||
        typeof state.jobCleanup.artifact !== "string"
      ) {
        throw new Error(
          "Worker exited without verified child-local job cleanup. Job inventory is unknown. " +
            "Recover the child controller or explicitly inspect/adopt its retained jobs with " +
            "user authorization before recovery. Refusing reap",
        );
      }
      const artifactName = state.jobCleanup.artifact.slice(store.directory.length + 1);
      if (store.path(artifactName) !== state.jobCleanup.artifact)
        throw new Error("Invalid child job cleanup artifact");
      const cleanup = readPrivateJson(state.jobCleanup.artifact) as {
        workerEpoch?: string;
        report?: { subagents?: unknown };
      };
      if (cleanup.workerEpoch !== manifest.workerEpoch)
        throw new Error("Child job cleanup receipt identity mismatch. Refusing reap");
      if (!cleanup.report?.subagents)
        throw new Error(
          "Worker lacks verified recursive subagent cleanup. Recover its controller before reap",
        );
    };
    /** A worker that died before sealing requires explicit force unless it never began cleanup. */
    const verifyCleanupOrForce = async () => {
      try {
        verifyCleanup();
      } catch (error) {
        let noCleanupRecord = false;
        if (!options.force) {
          const state = store.readState();
          noCleanupRecord =
            !state.sealed && state.reapReservation === undefined && state.jobCleanup === undefined;
        }
        if (options.confirmAdoptedCleanup) {
          await this.cancelDeadJobsWithAdoptedCleanup(manifest, options.confirmAdoptedCleanup);
        } else {
          await this.cancelDeadJobs(manifest);
        }
        // A hard-killed worker never writes a cleanup record. Its ended scope proves it
        // exited, so after cancelling its jobs a normal reap may finish it.
        // Descendants and worktrees are checked before this boundary.
        if (!options.force && !noCleanupRecord) throw error;
      }
    };
    let dead = (await this.inspect(manifest)).dead;
    if (dead && manifest.verification?.length && !options.force && !options.automatic)
      throw new Error(
        "Configured verification cannot be freshly run on a dead worker. Use force:true with an " +
          "audited reason to bypass verification only",
      );
    if (!dead) {
      let status: Awaited<ReturnType<typeof callTuiWorker>> | undefined;
      try {
        status = await callTuiWorker(
          manifest,
          { operation: "status" },
          { timeoutMs: this.workerStatusTimeoutMs },
        );
      } catch (error) {
        if (!options.force || !workerRpcUnanswered(error)) throw error;
        forceStopProof = await this.forceStop(manifest);
        await options.onVerifiedStop?.(forceStopProof);
        dead = true;
      }
      if (!dead) {
        if (isRetainedWorkerStatus(status!))
          throw new Error("Worker controller stopped. Retry reap against its saved state");
        if (!status!.ok)
          throw new Error(
            `Worker cleanup query failed (${status!.code}). Recover its controller. ` +
              "Retry reap after repair. No pane was killed",
          );
        if ((status!.data as any)?.recursiveCleanup !== true)
          throw new Error(
            "Worker lacks recursive subagent cleanup support. A legacy worker may be pinned " +
              "to an old immutable --extension entrypoint. " +
              "Ordinary reload/resume may not upgrade it. " +
              "Preserve the pane and recover a current child-local controller with verified " +
              "job/subagent cleanup before reaping. No pane was killed",
          );
        const response = await callTuiWorker(
          manifest,
          {
            operation: "prepare_reap",
            ...(options.force ? { force: true, reason: options.reason! } : {}),
          },
          {
            requestId:
              options.requestId ??
              `reap:${manifest.workerEpoch}:${
                options.force
                  ? createHash("sha256").update(options.reason!).digest("hex").slice(0, 12)
                  : "verify"
              }`,
            timeoutMs: prepareReapBudget(manifest),
            onRequestId: options.onRequestId,
          },
        );
        await options.onCleanupReceipt?.(response);
        if (!response.ok)
          throw new Error(`Worker reap rejected: ${response.code}: ${response.message}`);
        // The worker exits on its own once its cleanup reservation is saved.
        const deadline = Date.now() + timeoutMs;
        while (!dead && Date.now() < deadline) {
          await pause(50);
          dead = (await this.inspect(manifest)).dead;
        }
        if (!dead)
          throw new Error(
            "Worker has not exited after idle cleanup reservation. Refusing to kill a live Pi",
          );
      }
    }
    // A dead worker cannot delegate cleanup. Its saved session scopes job cleanup.
    // Verification and recursive cleanup remain separate.
    await verifyCleanupOrForce();
    // Guarded worktree reconciliation must finish (or audit a forced bypass)
    // while the retained coordinator pane is still available on failure.
    await options.beforeRemove?.();
    await this.reapDeadJobsWithAdoptedCleanup(manifest, options.confirmAdoptedCleanup);
    await this.removePane(placement);
    atomicPrivateJson(store.path("reaped.json"), {
      workerEpoch: manifest.workerEpoch,
      paneId: placement.paneId,
      reapedAt: new Date().toISOString(),
      ...(options.force ? { forced: true, reason: options.reason } : {}),
    });
    return forceStopProof;
  }
}
