// Offline provider fixture for native named-subagent-profile acceptance tests.
// Loaded explicitly by the parent and from isolated child settings; never uses HTTP.
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { spawn } from "node:child_process";
import { existsSync, watch } from "node:fs";
import { appendFile, mkdtemp, open, readdir, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { installLocalJobController } from "../shared/background-job.js";
import { worktreeLock } from "../shared/worktree-lock.ts";

const providerId = "offline-profile-fixture";
const models = [
  "parent",
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6-luna",
  "scout-v1",
  "worker-v1",
  "reviewer-v1",
  "oracle-v1",
  "changed-v2",
].map((id) => ({
  id,
  name: id,
  reasoning: true,
  input: ["text"],
  contextWindow: 128_000,
  maxTokens: 4096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}));

function contentText(message: any): string {
  return typeof message?.content === "string"
    ? message.content
    : Array.isArray(message?.content)
      ? message.content
          .filter((part: any) => part?.type === "text")
          .map((part: any) => part.text ?? "")
          .join("\n")
      : "";
}

function offlineMessage(model: any, content: any[], stopReason: string) {
  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content,
    stopReason,
    timestamp: Date.now(),
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForPrivateRelease(file: string): Promise<void> {
  const releaseAll = join(dirname(file), "ALL");
  const released = () => existsSync(file) || existsSync(releaseAll);
  return new Promise((resolve) => {
    if (released()) return resolve();
    const watcher = watch(dirname(file), (_event, name) => {
      if ((name === null || name === basename(file) || name === "ALL") && released()) {
        watcher.close();
        resolve();
      }
    });
    if (released()) {
      watcher.close();
      resolve();
    }
  });
}

function waitForPaseoReapHistory(file: string, timeoutMs = 35_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      watcher.close();
      error ? reject(error) : resolve();
    };
    if (existsSync(file)) return resolve();
    const watcher = watch(dirname(file), (_event, name) => {
      if ((name === null || name === basename(file)) && existsSync(file)) finish();
    });
    const timer = setTimeout(
      () => finish(new Error("Timed out waiting for live PASEO reap/history confirmation")),
      timeoutMs,
    );
    if (existsSync(file)) finish();
  });
}

type TrackedContender = {
  child: any;
  result: Promise<number>;
  settled: boolean;
};

function trackContender(child: any): TrackedContender {
  const contender: TrackedContender = { child, result: Promise.resolve(-1), settled: false };
  contender.result = new Promise((resolve, reject) => {
    let spawnError: Error | undefined;
    child.once("error", (error: Error) => {
      spawnError = error;
    });
    child.once("close", (code: number | null, signal: string | null) => {
      contender.settled = true;
      if (spawnError) reject(spawnError);
      else if (code === null) reject(new Error(`flock contender exited by ${signal}`));
      else resolve(code);
    });
  });
  void contender.result.catch(() => {});
  return contender;
}

async function contenderExit(contender: TrackedContender, timeoutMs = 3000): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      contender.result,
      new Promise<number>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("flock contender exceeded its test bound")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function collectAfterHelperExit(): Promise<void> {
  const bun = (globalThis as any).Bun;
  if (typeof bun?.gc !== "function") throw new Error("Compiled Bun GC is required for this probe");
  await new Promise<void>((resolve) => setImmediate(resolve));
  bun.gc(true);
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function lockDescriptor(path: string): Promise<number> {
  for (const entry of await readdir("/proc/self/fd")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if ((await readlink(`/proc/self/fd/${entry}`)) === path) return Number(entry);
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  throw new Error("Could not find the retained lock descriptor in /proc/self/fd");
}

async function runBunWorktreeLockProbe(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pi-bun-worktree-lock-"));
  const path = join(root, "record.lock");
  const sentinelPath = join(root, "sentinel");
  let release: Awaited<ReturnType<typeof worktreeLock>>;
  let phase = "initial lock acquisition";
  let failure: unknown;
  const contenders: TrackedContender[] = [];
  const sentinelHandles: any[] = [];
  const cleanupFailures: unknown[] = [];
  try {
    release = await worktreeLock(path);
    if (!release) throw new Error("Initial worktree lock acquisition failed");
    phase = "post-helper GC and assertOwned";
    await collectAfterHelperExit();
    await release.assertOwned();

    phase = "nonblocking kernel contention";
    const busy = trackContender(spawn("flock", ["--nonblock", "-E", "75", path, "true"]));
    contenders.push(busy);
    if ((await contenderExit(busy)) !== 75)
      throw new Error("A fresh nonblocking flock contender acquired the retained lock");

    phase = "waiting contender before release";
    const waiting = trackContender(spawn("flock", ["--wait", "3", "-E", "75", path, "true"]));
    contenders.push(waiting);
    let waitingFinished = false;
    const waitingResult = contenderExit(waiting).then(
      (code) => {
        waitingFinished = true;
        return code;
      },
      (error) => {
        waitingFinished = true;
        throw error;
      },
    );
    void waitingResult.catch(() => {});
    await delay(50);
    if (waitingFinished)
      throw new Error("Waiting flock contender finished before explicit release");
    phase = "waiting contender acquisition after release";
    await release();
    release = undefined;
    if ((await waitingResult) !== 0)
      throw new Error("Waiting flock contender failed after explicit release");

    phase = "worktree lock reacquisition";
    release = await worktreeLock(path);
    if (!release) throw new Error("Worktree lock did not reacquire after release");
    await release();
    release = await worktreeLock(path);
    if (!release) throw new Error("Worktree lock did not reacquire for descriptor reuse");
    phase = "released lock descriptor reuse";
    const fd = await lockDescriptor(path);
    await release();
    release = undefined;

    let sentinel: any;
    for (let attempt = 0; attempt < 8; attempt++) {
      const handle = await open(sentinelPath, "a+");
      sentinelHandles.push(handle);
      if (handle.fd === fd) {
        sentinel = handle;
        break;
      }
    }
    if (!sentinel) throw new Error("Could not observe bounded reuse of the released lock fd");
    phase = "late helper GC with reused sentinel fd";
    await collectAfterHelperExit();
    await sentinel.stat();
    await sentinel.writeFile("descriptor survived late helper finalization\n");
  } catch (error) {
    failure = error;
  }

  for (const contender of contenders) {
    if (!contender.settled) {
      try {
        contender.child.kill("SIGKILL");
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    try {
      await contenderExit(contender, 1000);
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  if (release) {
    try {
      await release();
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  for (const handle of sentinelHandles) {
    try {
      await handle.close();
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  try {
    await rm(root, { recursive: true, force: true });
  } catch (error) {
    cleanupFailures.push(error);
  }

  if (failure || cleanupFailures.length) {
    const detail = (error: unknown) =>
      error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const cause = failure ? `probe failed during ${phase}: ${detail(failure)}` : "probe passed";
    const cleanup = cleanupFailures.map((error) => `cleanup failed: ${detail(error)}`);
    const report = new Error([cause, ...cleanup].join("; ")) as Error & { cause?: unknown };
    if (failure) report.cause = failure;
    throw report;
  }
  return process.versions.bun ?? "unknown";
}

export default async function profileFixture(pi: any) {
  globalThis.fetch = (async () => {
    throw new Error("HTTP_FORBIDDEN_PROFILE_FIXTURE");
  }) as any;
  // A loaded extension tool with no network access lets actual child requests
  // prove profile activation without making HTTP calls.
  pi.registerTool({
    name: "fetch",
    label: "Offline fetch",
    description: "Offline profile tool fixture",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { content: [{ type: "text", text: "Offline fetch fixture" }], details: {} };
    },
  });
  let handledUserCount = 0;
  let toolCallId = 0;
  const log = process.env.PROFILE_FIXTURE_LOG;
  const append = async (row: Record<string, unknown>) => {
    if (!log) throw new Error("PROFILE_FIXTURE_LOG is required");
    await appendFile(log, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  };

  // These disposable raw-Pi profile workers install no background-job tool or
  // persisted job inventory. Explicitly attest that test-only empty inventory,
  // as in tui-worker-test-empty-jobs.ts, rather than weakening production reap.
  if (process.env.PI_TUI_WORKER_MANIFEST) {
    let uninstallJobController: (() => void) | undefined;
    pi.on("session_start", (_event: any, ctx: any) => {
      if (pi.getAllTools().some((tool: any) => tool.name === "background_job"))
        throw new Error("Profile fixture unexpectedly has a real job tool");
      uninstallJobController?.();
      uninstallJobController = installLocalJobController({
        sessionId: ctx.sessionManager.getSessionId(),
        async execute() {
          throw new Error("The isolated profile worker has no background_job tool");
        },
        async cancelOwnedActiveJobs() {
          return 0;
        },
        async prepareReap(preserve: (report: unknown) => Promise<void>) {
          await preserve({ jobs: [], fixture: "isolated profile worker; no job tool installed" });
          return () => {};
        },
      });
    });
    pi.on("session_shutdown", () => uninstallJobController?.());
  }

  const scenario = JSON.parse(process.env.PROFILE_SCENARIO ?? "{}");
  if (scenario.worktreeLockBun) {
    try {
      const runtime = await runBunWorktreeLockProbe();
      await append({ event: "bun_worktree_lock_probe", runtime, passed: true, network: false });
    } catch (error) {
      const row = {
        event: "bun_worktree_lock_probe",
        runtime: process.versions.bun ?? "unknown",
        passed: false,
        failure: String(error).slice(0, 768),
        network: false,
      };
      try {
        await append(row);
      } catch (recordError) {
        const combined = new Error(
          `${row.failure}; failed to record probe failure: ${String(recordError).slice(0, 256)}`,
        ) as Error & { cause?: unknown };
        combined.cause = error;
        throw combined;
      }
      throw error;
    }
  }
  if (scenario.dedicated && !process.env.PI_SUBAGENT_ID) {
    const { registerDedicatedCoordinatorProbe } =
      await import("./dedicated-coordinator-native-probe.ts");
    registerDedicatedCoordinatorProbe(pi, append);
  }
  if (!process.env.PI_SUBAGENT_ID && process.env.PASEO_E2E_REAP_HISTORY_ROOT) {
    pi.registerTool({
      name: "fixture_paseo_reap_barrier",
      label: "Wait for PASEO reap history verification",
      description: "Hold the private parent open until PASEO verifies terminal history",
      parameters: {
        type: "object",
        properties: { group_id: { type: "string", pattern: "^subagent-job-[a-f0-9]{24}$" } },
        required: ["group_id"],
        additionalProperties: false,
      },
      async execute(_id: string, params: any) {
        const groupId = String(params.group_id ?? "");
        if (!/^subagent-job-[a-f0-9]{24}$/.test(groupId))
          throw new Error("Invalid private reap group identity");
        await waitForPaseoReapHistory(
          join(process.env.PASEO_E2E_REAP_HISTORY_ROOT!, `history-${groupId}`),
        );
        return {
          content: [{ type: "text", text: "PASEO terminal status and history replay confirmed" }],
          details: {},
        };
      },
    });
  }

  pi.on("tool_call", async (event: any, ctx: any) => {
    if (event.toolName === "subagent")
      await append({
        event: "subagent_call",
        args: event.input,
        cwd: ctx.cwd,
        processCwd: process.cwd(),
        home: process.env.HOME,
        agentDir: process.env.PI_CODING_AGENT_DIR,
        projectTrusted: ctx.isProjectTrusted?.() === true,
        network: false,
      });
  });

  if (process.env.PROFILE_FIXTURE_UNTRUSTED_PROJECT === "1")
    pi.on("project_trust", async (event: any, ctx: any) => {
      await append({
        event: "project_trust",
        cwd: event.cwd,
        processCwd: process.cwd(),
        home: process.env.HOME,
        agentDir: process.env.PI_CODING_AGENT_DIR,
        decision: "no",
        network: false,
      });
      return { trusted: "no" };
    });

  if (process.env.PROFILE_FIXTURE_AGENTSH === "1") {
    (globalThis as any).__AGENTSH_PI__ = {
      getSupervisorState: () => ({
        configured: true,
        active: true,
        protocol: "mock-ndjson",
        status: "connected",
      }),
      subagentAdapter: {
        async execute(_toolCallId: string, args: any) {
          await append({ event: "adapter_call", args, network: false });
          const tasks = Array.isArray(args.tasks) ? args.tasks : args.chain;
          return {
            content: [{ type: "text", text: "Offline adapter result" }],
            details: {
              mode: Array.isArray(args.chain)
                ? "chain"
                : Array.isArray(args.tasks)
                  ? "parallel"
                  : "single",
              results: (tasks ?? [args]).map((task: any, index: number) => ({
                child: index + 1,
                label: `task ${index + 1}`,
                task: task.task,
                exitCode: 0,
                messages: [],
                stderr: "",
                usage: {},
              })),
            },
          };
        },
        detailsFailed: () => false,
        renderCall: () => undefined,
        renderResult: () => undefined,
      },
    };
  }

  const provider = {
    api: "offline-profile-fixture",
    apiKey: "synthetic-not-a-credential",
    baseUrl: "http://127.0.0.1:1",
    models,
    streamSimple(model: any, context: any, options: any = {}) {
      const child = Boolean(process.env.PI_SUBAGENT_ID);
      const systemMessages = (context.messages ?? []).filter(
        (message: any) => message.role === "system",
      );
      const request = {
        event: "dispatch",
        role: child ? "child" : "parent",
        childId: process.env.PI_SUBAGENT_ID,
        provider: model.provider,
        model: model.id,
        reasoning: options.reasoning,
        systems: systemMessages.map((message: any) => ({
          content: message.content,
          sections: message.sections,
          toolsAdded: message.toolsAdded?.map((tool: any) => tool.name),
          toolsRemoved: message.toolsRemoved?.map((tool: any) => tool.name),
        })),
        userMessages: (context.messages ?? [])
          .filter((message: any) => message.role === "user")
          .map(contentText),
      };
      const users = request.userMessages as string[];
      let content: any[] = [
        {
          type: "text",
          text: child ? "Offline profile child complete" : "Offline parent complete",
        },
      ];
      let stopReason = "stop";
      if (child && process.env.PI_DEDICATED_GOAL_CHILD === "1") {
        content = [
          { type: "text", text: "Waiting for the private lifecycle probe." },
          {
            type: "toolCall",
            id: `profile-goal-wait-${++toolCallId}`,
            name: "goal_wait",
            arguments: {
              reason: "Waiting for the private lifecycle probe",
              resume_after_ms: 300000,
            },
          },
        ];
        stopReason = "toolUse";
      }
      if (!child && users.length > handledUserCount) {
        handledUserCount = users.length;
        const last = users.at(-1) ?? "";
        let args: Record<string, unknown> = {};
        let scenario: Record<string, unknown> = {};
        const resume = last.match(/resume-task:\s*(subagent-task-[a-f0-9]{24})/i);
        const reap = last.match(/reap-group:\s*(subagent-job-[a-f0-9]{24})/i);
        const cancel = last.match(/cancel-group:\s*(subagent-job-[a-f0-9]{24})/i);
        const reapHistory = last.match(
          /wait-for-paseo-reap-history:\s*(subagent-job-[a-f0-9]{24})/i,
        );
        if (reapHistory) args = { group_id: reapHistory[1] };
        else if (cancel) args = { operation: "cancel", job_id: cancel[1] };
        else if (resume)
          args = {
            operation: "resume",
            task_id: resume[1],
            message: "Continue using the retained profile contract.",
          };
        else if (reap) args = { operation: "reap", job_id: reap[1] };
        else {
          scenario = JSON.parse(process.env.PROFILE_SCENARIO ?? "{}") as Record<string, unknown>;
          args = (
            scenario.params && typeof scenario.params === "object" ? scenario.params : scenario
          ) as Record<string, unknown>;
        }
        const dedicatedProbe = scenario.dedicated && !resume && !reap && !reapHistory;
        content = [
          {
            type: "toolCall",
            id: `profile-test-${++toolCallId}`,
            name: reapHistory
              ? "fixture_paseo_reap_barrier"
              : dedicatedProbe
                ? "fixture_dedicated_probe"
                : "subagent",
            arguments: dedicatedProbe ? {} : args,
          },
        ];
        stopReason = "toolUse";
      }
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        try {
          await append({
            ...request,
            tmux: process.env.TMUX,
            tmuxPane: process.env.TMUX_PANE,
            path: process.env.PATH,
            network: false,
          });
          const releaseRoot = process.env.PASEO_E2E_RELEASE_ROOT;
          const taskId = process.env.PI_HARNESS_TASK_ID;
          const childId = process.env.PI_HARNESS_CHILD_ID;
          const releaseFile =
            releaseRoot && taskId && childId
              ? join(releaseRoot, `${taskId}-${childId}`)
              : process.env.PASEO_E2E_RELEASE_FILE;
          if (child && process.env.PASEO_E2E_HOLD_CHILD === "1" && releaseFile)
            await waitForPrivateRelease(releaseFile);
          const message = offlineMessage(model, content, stopReason);
          stream.push({ type: "done", reason: stopReason, message });
          stream.end();
        } catch (error) {
          const message = offlineMessage(model, [], "error");
          message.errorMessage = String(error);
          stream.push({ type: "error", reason: "error", error: message });
          stream.end();
        }
      });
      return stream;
    },
  };
  pi.registerProvider(providerId, provider);
  pi.registerProvider("offline-routing-fixture", provider);
}
