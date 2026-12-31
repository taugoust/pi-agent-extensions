import { createHash } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  currentAgentSH,
  type AgentSHPiAPI,
  type AgentSHTransportAuthentication,
  type PiAutoGoalHostBinding,
} from "../sandbox/api.ts";
import { managedGoalBinding } from "./managed-goal.ts";
import { validatePiAutoWorkerManifest } from "./pi-auto-goal-receipt.ts";
import { privateDirectory, readPrivateJson, TuiWorkerStore } from "./tui-worker-store.ts";
import { TUI_WORKER_MANIFEST_ENV, type TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";
import { isAgentSHChildProcess } from "../shared/agentsh-mode.ts";

const CONTROL_HEADER = "X-AgentSH-Detached-Control-Token";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
type HostBinding = PiAutoGoalHostBinding;

/** Authenticate a retained VM launch before bypassing native-only operator propagation.
 * This is not live VM command authority: that still needs the REST proof below.
 */
export function isPiAutoGoalManagedLaunch(expected: TuiWorkerManifest): boolean {
  try {
    if (expected.assignedGoal?.backend !== "pi-auto" || !expected.piAutoGoal) return false;
    const directory = dirname(expected.controlSocket);
    const worker = new TuiWorkerStore(directory).readManifest();
    const manifestPath = join(directory, "pi-auto-goal-manifest.json");
    if (
      !isDeepStrictEqual(managedGoalBinding(worker), managedGoalBinding(expected)) ||
      !isDeepStrictEqual(worker.piAutoGoal, expected.piAutoGoal) ||
      expected.piAutoGoal.workerExecutable !== expected.assignedGoal.piAutoWorkerBin ||
      expected.piAutoGoal.manifestPath !== manifestPath
    )
      return false;
    const binding = managedGoalBinding(worker);
    const raw = validatePiAutoWorkerManifest(
      readPrivateJson(manifestPath),
      binding.identity,
      binding.entryId,
      {
        workerDirectory: directory,
        sessionFile: worker.sessionFile,
        repositories: worker.piAutoGoal!.repositoryBindings,
        resumeDraftId: worker.piAutoGoal!.resumeDraftId,
      },
    );
    return (
      raw.schema_version === 1 &&
      isDeepStrictEqual(raw.binding, JSON.parse(JSON.stringify(managedGoalBinding(worker)))) &&
      isDeepStrictEqual(raw.repos, worker.assignedGoal!.repos) &&
      raw.session_file === worker.sessionFile &&
      raw.receipt_path === join(directory, "pi-auto-goal-receipt.json")
    );
  } catch {
    return false;
  }
}

/** Host bootstrap identity, not command authority. Environment markers alone never suffice.
 * The retained worker, private launch contract and exact VM state must agree before the
 * sandbox may treat this host Pi as its own supervisor's root rather than an AgentSH child.
 * No credential, account data or host state path is sent to the guest or model.
 */
export function piAutoGoalHostBinding(
  env: NodeJS.ProcessEnv = process.env,
  expected?: TuiWorkerManifest,
  // Trusted helpers pass only their already captured credential after env snapshot stripping.
  // Omission preserves the live host getter. A present environment token must still agree.
  capturedControlToken?: string,
): HostBinding | undefined {
  try {
    if (
      env.PI_AUTO !== "1" ||
      env.PI_AUTO_GOAL_WORKER !== "1" ||
      env.PI_DEDICATED_GOAL_CHILD !== "1" ||
      env.AGENTSH_CHILD_CAPABILITY?.trim() ||
      env.AGENTSH_SUBAGENT_ID?.trim() ||
      Number(env.AGENTSH_SUBAGENT_DEPTH) > 0
    )
      return undefined;
    const path = env[TUI_WORKER_MANIFEST_ENV];
    if (!path || !isAbsolute(path)) return undefined;
    const worker = new TuiWorkerStore(dirname(path)).readManifest();
    if (
      worker.assignedGoal?.backend !== "pi-auto" ||
      !worker.piAutoGoal ||
      worker.childId !== env.PI_SUBAGENT_ID ||
      (expected &&
        (!isDeepStrictEqual(managedGoalBinding(worker), managedGoalBinding(expected)) ||
          !isDeepStrictEqual(worker.piAutoGoal, expected.piAutoGoal)))
    )
      return undefined;
    const raw = readPrivateJson(worker.piAutoGoal.manifestPath) as Record<string, any>;
    if (
      raw.schema_version !== 1 ||
      !isDeepStrictEqual(raw.binding, JSON.parse(JSON.stringify(managedGoalBinding(worker)))) ||
      !isDeepStrictEqual(raw.binding, JSON.parse(env.PI_DEDICATED_GOAL_BINDING || "null")) ||
      !isDeepStrictEqual(raw.repos, raw.binding.repos) ||
      typeof raw.receipt_path !== "string" ||
      dirname(raw.receipt_path) !== dirname(worker.piAutoGoal.manifestPath)
    )
      return undefined;
    const sessionId = env.AGENTSH_SESSION_ID || "";
    if (!/^session-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(sessionId)) return undefined;
    const directory = privateDirectory(join(worker.piAutoGoal.stateDirectory, "sessions"));
    const state = readPrivateJson(join(directory, `${sessionId}.json`)) as Record<string, any>;
    if (
      state.schema_version !== 3 ||
      state.session_id !== sessionId ||
      state.runtime_profile !== "pi-microvm" ||
      state.goal_receipt_path !== raw.receipt_path ||
      typeof state.supervisor_sock !== "string" ||
      !isAbsolute(state.supervisor_sock) ||
      ![state.supervisor_sock, `unix://${state.supervisor_sock}`].includes(
        env.AGENTSH_SESSION_SUPERVISOR ?? "",
      ) ||
      !Number.isSafeInteger(state.supervisor_generation) ||
      state.supervisor_generation <= 0 ||
      String(state.supervisor_generation) !== env.AGENTSH_SESSION_SUPERVISOR_GENERATION ||
      typeof state.supervisor_incarnation !== "string" ||
      !state.supervisor_incarnation ||
      state.supervisor_incarnation !== env.AGENTSH_SESSION_SUPERVISOR_INCARNATION ||
      typeof state.event_token !== "string" ||
      !state.event_token.trim() ||
      state.event_token !==
        (capturedControlToken === undefined
          ? env.AGENTSH_DETACHED_CONTROL_TOKEN
          : capturedControlToken) ||
      (env.AGENTSH_DETACHED_CONTROL_TOKEN !== undefined &&
        state.event_token !== env.AGENTSH_DETACHED_CONTROL_TOKEN) ||
      !isDeepStrictEqual(
        state.git_draft?.repositories?.map((repo: any) => repo.repository).sort(),
        [...raw.repos].sort(),
      )
    )
      return undefined;
    return {
      sessionId,
      socketPath: state.supervisor_sock,
      generation: state.supervisor_generation,
      incarnationId: state.supervisor_incarnation,
      tokenDigest: digest(state.event_token),
    };
  } catch {
    return undefined;
  }
}

/** A Pi child ID is not an AgentSH child capability. Only the exact owned VM host
 * may use its root transport; actual AgentSH child markers always win.
 */
export function usesAgentSHChildTransport(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    isAgentSHChildProcess(env) ||
    Boolean(env.AGENTSH_SUBAGENT_ID?.trim()) ||
    Number(env.AGENTSH_SUBAGENT_DEPTH) > 0 ||
    (Boolean(env.PI_SUBAGENT_ID?.trim()) && !piAutoGoalHostBinding(env))
  );
}

/** Preserve native guard semantics; a VM worker never borrows a native guard grant. */
export function workerCommandAuthority(
  manifest: TuiWorkerManifest,
  nativeGuardActive: boolean,
  bridge: AgentSHPiAPI | undefined = currentAgentSH(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (manifest.launchMode === "agentsh-child") {
    const child = manifest.agentSHChildEnvironment;
    const supervisor = bridge?.getSupervisorState();
    if (
      !bridge?.getSupervisorTransportAuthentication ||
      !child ||
      supervisor?.active !== true ||
      supervisor.protocol !== "rest" ||
      !["connected", "pending"].includes(supervisor.status)
    )
      return false;
    let auth: AgentSHTransportAuthentication;
    try {
      auth = bridge.getSupervisorTransportAuthentication();
    } catch (error) {
      // Matched by name. A retained client can come from another module instance after /reload.
      if (error instanceof Error && error.name === "AgentSHCredentialMismatchError") return false;
      throw error;
    }
    return Boolean(
      child.AGENTSH_CHILD_CAPABILITY &&
      auth.headers["X-AgentSH-Child-Capability"] === child.AGENTSH_CHILD_CAPABILITY &&
      auth.socketPath === child.AGENTSH_SESSION_SUPERVISOR &&
      auth.sessionId === child.AGENTSH_SESSION_ID &&
      String(auth.generation) === child.AGENTSH_SESSION_SUPERVISOR_GENERATION &&
      auth.incarnationId === child.AGENTSH_SESSION_SUPERVISOR_INCARNATION,
    );
  }
  return manifest.assignedGoal?.backend === "pi-auto"
    ? piAutoGoalCommandAuthority(manifest, bridge, env)
    : manifest.launchMode !== "guard-only" || nativeGuardActive;
}

/** Command authority additionally needs the sandbox's authenticated, attached live REST
 * transport. A saved state, PI_AUTO flag, native guard or mock supervisor cannot grant it.
 */
export function piAutoGoalCommandAuthority(
  manifest: TuiWorkerManifest,
  bridge: AgentSHPiAPI | undefined = currentAgentSH(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const binding = piAutoGoalHostBinding(env, manifest);
    if (!binding || !bridge?.getSupervisorTransportAuthentication) return false;
    const state = bridge.getSupervisorState();
    if (
      state.protocol !== "rest" ||
      state.active !== true ||
      !["connected", "pending"].includes(state.status) ||
      state.sessionId !== binding.sessionId ||
      state.socketPath !== binding.socketPath
    )
      return false;
    // This accessor verifies current client/session/generation/incarnation, and refuses
    // disconnected clients. Never return or log these trusted host-only headers.
    const auth = bridge.getSupervisorTransportAuthentication();
    return (
      auth.sessionId === binding.sessionId &&
      auth.socketPath === binding.socketPath &&
      auth.generation === binding.generation &&
      auth.incarnationId === binding.incarnationId &&
      typeof auth.headers?.[CONTROL_HEADER] === "string" &&
      digest(auth.headers[CONTROL_HEADER]) === binding.tokenDigest
    );
  } catch {
    return false;
  }
}
