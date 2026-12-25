import {
  extractToolPresentation,
  validateToolPresentationArguments,
} from "../shared/tool-presentation.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { AdmissionLane } from "../idle-context-warning/admission.ts";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { processIdentity } from "./tui-worker-tmux.ts";
import { createHash } from "node:crypto";
import { TuiWorkerStore, readPrivateJson, validateWorkerManifest } from "./tui-worker-store.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { workspaceIdentity } from "./acceptance.ts";
import {
  callTuiWorker,
  applyTuiWorkerOperatorMode,
  exchangeTuiWorker,
  workerRequest,
} from "./tui-worker-client.ts";
import { validateLiveEvents, validateLiveStatus } from "./live-conversation.ts";
import type { TuiWorkerManifest, TuiWorkerResponse } from "../shared/tui-worker-protocol.ts";

async function waitForPromptReceipt(
  next: () => Promise<TuiWorkerResponse>,
): Promise<TuiWorkerResponse> {
  const deadline = Date.now() + 2000;
  let response = await next();
  while (response.ok && response.receipt === "queued" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    response = await next();
  }
  assert.notEqual(
    response.ok && response.receipt === "queued",
    true,
    "prompt dispatch stayed queued",
  );
  return response;
}

async function queuedPromptFailures(server: TuiWorkerServer) {
  const notifications = await Promise.all(
    server.state.events
      .filter((event) => event.kind === "notification")
      .map(async (event) => {
        const artifact = (event.data as { artifact: string }).artifact;
        return JSON.parse(await readFile(artifact, "utf8"));
      }),
  );
  return notifications.filter((notice) => typeof notice.prompt_request_id === "string");
}

export function manifestAt(directory: string): TuiWorkerManifest {
  return {
    protocol: 1,
    ownerSessionId: "parent",
    taskId: "task-1",
    runtimeId: "runtime-1",
    groupId: `subagent-job-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    attempt: 1,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    placement: {
      socketPath: "/tmp/tmux-test",
      serverEpoch: "123:456",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
    presentation: "background",
    launchMode: "none",
  };
}

test("initial prompt dispatch skips idle decision but later prompts still wait", async () => {
  const root = await mkdtemp(join(tmpdir(), "initial-idle-skip-"));
  const store = new TuiWorkerStore(root);
  const manifest = manifestAt(root);
  store.writeManifest(manifest);
  let skippedDecision: Promise<"ignore" | "compact" | "cancel"> | undefined;
  const server = new TuiWorkerServer(store, {
    isIdle: () => false,
    send() {
      skippedDecision = server.requestIdleDecision({
        model: "provider/model",
        idleMinutes: 31,
        contextPercent: 145,
      });
    },
    abort() {},
    shutdown() {},
  });
  try {
    const request = workerRequest(
      manifest,
      { operation: "prompt", mode: "steer", message: "resume" },
      `initial:${manifest.childId}`,
    );
    const accepted = await server.handle(request);
    assert.equal(await skippedDecision, "ignore");
    assert.equal(accepted.receipt, "accepted");
    assert.equal(
      server.state.events.some((event) => event.kind === "idle_decision_pending"),
      false,
    );
    assert.equal(
      server.state.events.some((event) => event.kind === "idle_decision_skipped"),
      true,
    );

    // Outside the initial dispatch the parent is still asked. Don't await it: it stays pending.
    const other = server.requestIdleDecision({
      model: "provider/model",
      idleMinutes: 31,
      contextPercent: 145,
    });
    other.catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      server.state.events.some((event) => event.kind === "idle_decision_pending"),
      true,
    );
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an unanswered idle decision continues after its deadline and tells the parent", async () => {
  const root = await mkdtemp(join(tmpdir(), "idle-decision-deadline-"));
  const store = new TuiWorkerStore(root);
  const manifest = manifestAt(root);
  store.writeManifest(manifest);
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {},
    shutdown() {},
  });
  server.idleDecisionTimeoutMs = 20;
  try {
    const decision = await server.requestIdleDecision({
      model: "provider/model",
      idleMinutes: 66,
      contextPercent: 20,
    });
    assert.equal(decision, "ignore");
    const status = await server.handle(workerRequest(manifest, { operation: "status" }));
    assert.equal(status.data.idleDecision, undefined);
    assert.equal(status.data.readyForPrompts, true);
    const notices = server.state.events.filter((event) => event.kind === "notification");
    assert.equal(notices.length, 1);
    const notice = JSON.parse(
      await readFile((notices[0].data as { artifact: string }).artifact, "utf8"),
    );
    assert.equal(notice.requires_guidance, false);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("turn state stays external to separate linked harness and worker trees", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-turn-wt-"));
  const repository = join(root, "repo");
  const harness = join(root, "harness");
  const workerCwd = join(root, "worker");
  const originalCwd = process.cwd();
  const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" });
  let server: TuiWorkerServer | undefined;
  try {
    git("init", repository);
    git(
      "-C",
      repository,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "Fixture",
    );
    git("-C", repository, "worktree", "add", "--detach", harness, "HEAD");
    git("-C", repository, "worktree", "add", "--detach", workerCwd, "HEAD");
    const directory = await mkdtemp(join(root, "state-"));
    const store = new TuiWorkerStore(directory);
    const manifest = { ...manifestAt(directory), activityCwd: workerCwd };
    store.writeManifest(manifest);
    process.chdir(harness);
    server = new TuiWorkerServer(store, {
      isIdle: () => true,
      verificationCwd: () => workerCwd,
      send() {},
      abort() {},
      shutdown() {},
    });
    const accepted = await server.handle(
      workerRequest(
        manifest,
        { operation: "prompt", message: "Continue", mode: "steer" },
        "linked-tree-prompt",
      ),
    );
    assert.equal(accepted.ok, true);
    server.settled({ cwd: workerCwd, assistant: { stopReason: "stop", content: [] } });
    assert.equal(server.state.phase, "settled");
    assert.equal(server.manifest.activityCwd, workerCwd);
    assert.equal(process.cwd(), harness);
    assert.equal(server.state.lastReport?.startsWith(`${directory}/`), true);
    assert.equal((readPrivateJson(server.state.lastReport!) as any).cwd, workerCwd);
    assert.deepEqual(
      await server.handle(
        workerRequest(
          manifest,
          { operation: "prompt", message: "Continue", mode: "steer" },
          "linked-tree-prompt",
        ),
      ),
      accepted,
    );
  } finally {
    await server?.close();
    process.chdir(originalCwd);
    await rm(root, { recursive: true, force: true });
  }
});

test("mixed yield and terminal read leave a tool-only delivered outcome complete", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-yield-read-"));
  const store = new TuiWorkerStore(directory);
  const manifest = { ...manifestAt(directory), acceptance: ["finish"] };
  store.writeManifest(manifest);
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    activeJobs: async () => 0,
    send() {},
    abort() {},
    shutdown() {},
  });
  const jobId = `job-${"a".repeat(24)}`;
  try {
    worker.running(true);
    worker.awaitJobIds([jobId]);
    await worker.observeJobResult("status", { job_id: jobId, status: "completed" });
    await worker.outcome({
      version: 1,
      state: "delivered",
      summary: "Completed after checking the job",
      acceptance: [{ criterion: "finish", status: "passed", evidence: "done" }],
      artifacts: [],
      remaining: [],
    });
    worker.settled({
      activeJobs: 0,
      assistant: { stopReason: "toolUse", content: [] },
    });
    const status = await worker.handle(
      workerRequest(manifest, { operation: "status" }, "status-after-yield-read"),
    );
    assert.equal((status.data as any).waitingOnJobs, false);
    assert.equal((status.data as any).accepted_delivery, true);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("accepted delivery waits for the parent's idle decision", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-accepted-idle-"));
  const store = new TuiWorkerStore(directory);
  const manifest = { ...manifestAt(directory), acceptance: ["finish"] };
  store.writeManifest(manifest);
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {},
    shutdown() {},
  });
  try {
    worker.running(true);
    await worker.outcome({
      version: 1,
      state: "delivered",
      summary: "Finished",
      acceptance: [{ criterion: "finish", status: "passed", evidence: "done" }],
      artifacts: [],
      remaining: [],
    });
    worker.settled({ assistant: { stopReason: "stop", content: [] } });
    const status = () => worker.handle(workerRequest(manifest, { operation: "status" }));
    assert.equal((await status()).data.accepted_delivery, true);
    const decision = worker.requestIdleDecision({
      model: "provider/model",
      idleMinutes: 31,
      contextPercent: 70,
    });
    void decision.catch(() => undefined);
    const pending = (await status()).data;
    assert.equal(pending.active, true);
    assert.equal(pending.accepted_delivery, false);
    await worker.handle(
      workerRequest(manifest, {
        operation: "idle_decision",
        decisionRequestId: pending.idleDecision.requestId,
        choice: "ignore",
      }),
    );
    assert.equal(await decision, "ignore");
    assert.equal((await status()).data.accepted_delivery, true);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a delivered Goal outcome after tool-use settlement is not latched waiting", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-goal-settlement-"));
  const store = new TuiWorkerStore(directory);
  const manifest = { ...manifestAt(directory), acceptance: ["finish"] };
  store.writeManifest(manifest);
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    activeJobs: async () => 0,
    send() {},
    abort() {},
    shutdown() {},
  });
  try {
    worker.running(true);
    worker.settled({ assistant: { stopReason: "toolUse", content: [] } });
    assert.equal(worker.state.waitingReport, undefined);
    await worker.outcome({
      version: 1,
      state: "delivered",
      summary: "Goal completed",
      acceptance: [{ criterion: "finish", status: "passed", evidence: "goal receipt" }],
      artifacts: [],
      remaining: [],
    });
    const status = await worker.handle(
      workerRequest(manifest, { operation: "status" }, "goal-settlement-status"),
    );
    assert.equal((status.data as any).waitingOnJobs, false);
    assert.equal((status.data as any).accepted_delivery, true);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("worker status includes the authenticated owned active-job snapshot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-active-jobs-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    activeJobs: async () => 2,
    send() {},
    abort() {},
    shutdown() {},
  });
  try {
    await worker.start();
    const status = await callTuiWorker(manifest, { operation: "status" });
    assert.equal(status.ok, true);
    assert.equal((status.data as any).activeJobs, 2);
    assert.equal((status.data as any).active, false);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("stopped worker status reads its saved record after cancel", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-stopped-status-"));
  const workerProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  await once(workerProcess, "spawn");
  const store = new TuiWorkerStore(directory);
  const manifest = {
    ...manifestAt(directory),
    panePid: workerProcess.pid!,
    paneProcessToken: await processIdentity(workerProcess.pid!),
  };
  store.writeManifest(manifest);
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    activeJobs: async () => 0,
    cancelOwnedJobs: async () => 0,
    send() {},
    abort() {},
    shutdown() {},
  });
  try {
    await worker.start();
    const outcome = store.artifact("outcome", 1, { state: "partial", summary: "kept" });
    worker.state.lastOutcome = outcome;
    assert.equal((await callTuiWorker(manifest, { operation: "cancel" })).ok, true);
    await worker.close();
    await assert.rejects(callTuiWorker(manifest, { operation: "status" }), { code: "ENOENT" });
    const exited = once(workerProcess, "exit");
    workerProcess.kill("SIGKILL");
    await exited;
    const status = await callTuiWorker(manifest, { operation: "status" });
    assert.equal(status.ok, true);
    const data = status.data as any;
    assert.equal(data.retained, true);
    assert.equal(data.lastOutcome, outcome);
    assert.ok(data.events.some((event: any) => event.kind === "cancelled"));
    assert.equal(data.readyForPrompts, false);
    assert.equal(data.accepted_delivery, false);
    assert.equal(data.pid, undefined);
    assert.equal(data.liveText, undefined);
    assert.equal(validateLiveStatus(status, manifest), undefined);
    assert.equal(
      validateLiveStatus(
        { ...status, data: { ...data, liveText: "cached", readyForPrompts: true } },
        manifest,
      ),
      undefined,
    );
    await assert.rejects(
      callTuiWorker(manifest, {
        operation: "prompt",
        mode: "follow_up",
        message: "Do not replay",
      }),
      { code: "ENOENT" },
    );
    await assert.rejects(
      callTuiWorker({ ...manifest, controlToken: "f".repeat(64) }, { operation: "status" }),
      { code: "ENOENT" },
    );
    await assert.rejects(
      callTuiWorker({ ...manifest, attempt: manifest.attempt + 1 }, { operation: "status" }),
      { code: "ENOENT" },
    );
  } finally {
    await worker.close();
    if (workerProcess.exitCode === null && workerProcess.signalCode === null) {
      const exited = once(workerProcess, "exit");
      workerProcess.kill("SIGKILL");
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("status keeps the transport error when worker liveness is unknown", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-unknown-status-"));
  try {
    const manifest = manifestAt(directory);
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifest);
    await assert.rejects(callTuiWorker(manifest, { operation: "status" }), { code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("plain report survives a yielded-job wait and the later completion reply", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-yielded-job-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let activeJobs = 1;
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    activeJobs: async () => activeJobs,
    send() {},
    abort() {},
    shutdown() {},
  });
  const jobId = `job-${"f".repeat(24)}`;
  const secondJobId = `job-${"e".repeat(24)}`;
  try {
    await worker.start();
    worker.running(true);
    worker.awaitJobIds([jobId, secondJobId]);
    worker.settled({
      activeJobs,
      assistant: { stopReason: "stop", content: [{ type: "text", text: "Job is running" }] },
    });
    activeJobs = 0;
    const status = await callTuiWorker(manifest, { operation: "status" });
    assert.equal((status.data as any).activeJobs, 0);
    assert.equal((status.data as any).waitingOnJobs, true);

    worker.consumeJobWake([{ kind: "job", id: jobId }]);
    assert.deepEqual(worker.state.waitingJobIds, [secondJobId]);
    worker.consumeJobWake([{ kind: "job", id: secondJobId }]);
    worker.running(true, true);
    worker.settled({
      assistant: { stopReason: "stop", content: [{ type: "text", text: "Final report" }] },
    });
    const report = JSON.parse(await readFile(worker.state.lastReport!, "utf8"));
    assert.equal(report.assistant.content[0].text, "Job is running");
    assert.equal(report.followups[0].content[0].text, "Final report");
    assert.equal(worker.state.waitingReport, undefined);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("parent-owned job control resolves the matching waiting-job latch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-job-control-latch-"));
  const store = new TuiWorkerStore(directory);
  const manifest = { ...manifestAt(directory), acceptance: ["finish"] };
  store.writeManifest(manifest);
  const jobId = `job-${"b".repeat(24)}`;
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    activeJobs: async () => 0,
    jobs: async () => ({ details: { job_id: jobId, status: "cancelled" } }),
    send() {},
    abort() {},
    shutdown() {},
  });
  try {
    worker.running(true);
    worker.awaitJobIds([jobId]);
    await worker.outcome({
      version: 1,
      state: "delivered",
      summary: "Completed task with pending job",
      acceptance: [{ criterion: "finish", status: "passed", evidence: "done" }],
      artifacts: [],
      remaining: [],
    });
    worker.settled({
      activeJobs: 1,
      assistant: { stopReason: "stop", content: [{ type: "text", text: "Waiting for job" }] },
    });
    const result = await worker.handle(
      workerRequest(
        manifest,
        { operation: "jobs", params: { action: "cancel", job_id: jobId } },
        "a".repeat(32),
      ),
    );
    assert.equal(result.ok, true);
    assert.equal(worker.state.waitingJobIds, undefined);
    assert.equal(worker.state.waitingReport, undefined);
    const status = await worker.handle(
      workerRequest(manifest, { operation: "status" }, "job-cancel-status"),
    );
    assert.equal((status.data as any).accepted_delivery, true);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("notification wakes retain report/outcome across restoration and append replies", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-report-wake-"));
  const store = new TuiWorkerStore(directory);
  const manifest = { ...manifestAt(directory), acceptance: ["finish"] };
  store.writeManifest(manifest);
  const adapter = { isIdle: () => true, send() {}, abort() {}, shutdown() {} };
  const original = new TuiWorkerServer(store, adapter);
  try {
    original.running(true);
    await original.outcome({
      version: 1,
      state: "delivered",
      summary: "Primary task report",
      acceptance: [{ criterion: "finish", status: "passed", evidence: "done" }],
      artifacts: [],
      remaining: [],
    });
    original.settled({
      assistant: { stopReason: "stop", content: [{ type: "text", text: "Initial reply" }] },
    });
    const priorReport = original.state.lastReport;
    const priorOutcome = original.state.lastOutcome;
    original.state.reportOutcome = undefined;
    original.store.writeState(original.state);

    original.running(true, true);
    const restored = new TuiWorkerServer(store, adapter);
    await restored.outcome({
      version: 1,
      state: "delivered",
      summary: "Later notification acknowledgement",
      acceptance: [{ criterion: "finish", status: "passed", evidence: "done again" }],
      artifacts: [],
      remaining: [],
    });
    restored.settled({
      assistant: { stopReason: "stop", content: [{ type: "text", text: "Late reply" }] },
    });
    const report = JSON.parse(await readFile(restored.state.lastReport!, "utf8"));
    assert.equal(report.assistant.content[0].text, "Initial reply");
    assert.equal(report.followups[0].content[0].text, "Late reply");
    assert.notEqual(restored.state.lastOutcome, priorOutcome);
    assert.equal(restored.state.reportOutcome, priorOutcome);
    assert.notEqual(restored.state.lastReport, priorReport);
    assert.equal(restored.state.reportWake, undefined);

    restored.running(true, true);
    restored.settled({
      assistant: {
        stopReason: "stop",
        content: [{ type: "text", text: "🌍".repeat(3000) }],
      },
    });
    const boundedReport = JSON.parse(await readFile(restored.state.lastReport!, "utf8"));
    const boundedReply = boundedReport.followups.at(-1).content[0].text;
    assert.ok(Buffer.byteLength(boundedReply) <= 4096);
    assert.equal(boundedReply.includes("�"), false);

    restored.running(true, true);
    restored.settled({
      error: "notification handling failed",
      assistant: { stopReason: "error", content: [{ type: "text", text: "Wake failed" }] },
    });
    const failedWake = await restored.handle(
      workerRequest(manifestAt(directory), { operation: "status" }, "failed-wake-status"),
    );
    assert.equal((failedWake.data as any).accepted_delivery, false);

    restored.running(true);
    assert.equal(restored.state.lastReport, undefined);
    assert.equal(restored.state.lastOutcome, undefined);
  } finally {
    await original.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  "trusted cleanup policy survives manifest persistence and old manifests default " + "false",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-worker-policy-"));
    try {
      const store = new TuiWorkerStore(directory, true);
      const manifest = { ...manifestAt(directory), cleanupWorktreesOnReap: true };
      store.writeManifest(manifest);
      assert.equal(store.readManifest().cleanupWorktreesOnReap, true);
      assert.equal(
        validateWorkerManifest({ ...manifest, cleanupWorktreesOnReap: undefined })
          .cleanupWorktreesOnReap,
        false,
      );
      assert.throws(
        () => validateWorkerManifest({ ...manifest, cleanupWorktreesOnReap: "yes" }),
        Error,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "idle settlement/partial outcome never dispatch gates; delivered outcome and explicit " +
    "verify do",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-worker-verify-trigger-"));
    const cwd = join(directory, "workspace");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(cwd);
    const manifest = {
      ...manifestAt(directory),
      verification: [{ command: "fixture verify" }],
    } as TuiWorkerManifest;
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifest);
    let idle = false,
      starts = 0;
    const jobId = `job-${"a".repeat(24)}`;
    const jobs = {
      async start() {
        starts++;
        return { details: { job_id: jobId } };
      },
      async resolve() {
        return jobId;
      },
      async attest() {
        return true;
      },
      async execute(_id: string, params: any) {
        return params.action === "reap"
          ? { isError: false }
          : {
              details: {
                job_id: jobId,
                status: "completed",
                exit_code: 0,
                streams: { available: true, stdout: "ok\\n", stderr: "" },
              },
            };
      },
    };
    const server = new TuiWorkerServer(store, {
      isIdle: () => idle,
      verificationCwd: () => cwd,
      verificationJobs: () => jobs,
      send() {},
      abort() {},
      shutdown() {},
    });
    const delivered = {
      version: 1,
      state: "delivered",
      summary: "Done",
      acceptance: [{ criterion: "fixture", status: "passed", evidence: "test" }],
      artifacts: [],
      remaining: [],
    };
    const partial = {
      version: 1,
      state: "partial",
      summary: "More work",
      acceptance: [],
      artifacts: [],
      remaining: ["continue"],
      next_action: "Continue",
    };
    try {
      await server.start();
      server.running(true);
      idle = true;
      server.settled({ assistant: { stopReason: "stop" } });
      assert.equal(starts, 0, "idle-only end of turn must not run verification");
      server.running(true);
      await server.outcome(partial);
      assert.equal(starts, 0, "partial outcome must not run verification");
      idle = true;
      server.settled({ assistant: { stopReason: "stop" } });
      assert.equal(starts, 0);
      idle = false;
      server.running(true);
      const delivery = server.outcome(delivered);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(starts, 1, "delivered task_outcome starts verification before idle settlement");
      await delivery;
      assert.equal(server.getVerificationSummary().status, "passed");
      // A separate RPC verification also runs while the model is active and does not confer
      // delivery.
      const explicit = await callTuiWorker(manifest, { operation: "verify" });
      assert.equal(explicit.ok, true);
      assert.equal(explicit.receipt, "accepted");
      assert.equal((explicit.data as any).verification.status, "checking");
      assert.equal(starts, 2);
      let status: any;
      for (let attempt = 0; attempt < 100; attempt++) {
        status = await callTuiWorker(manifest, { operation: "status" });
        if ((status.data as any).verification.status !== "checking") break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(
        (status.data as any).active,
        true,
        "verification does not hide concurrent model activity",
      );
      assert.equal(
        (status.data as any).accepted_delivery,
        false,
        "checking alone cannot accept while the task turn is active",
      );
      const retry = await callTuiWorker(
        manifest,
        { operation: "verify" },
        { requestId: explicit.requestId },
      );
      assert.equal(
        retry.receipt,
        "applied",
        "completed request retries receive the persisted terminal response",
      );
      assert.equal((retry.data as any).verification.status, "passed");
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("slow explicit verification leaves status and cancellation responsive", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-verify-control-"));
  const cwd = join(directory, "workspace");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(cwd);
  const manifest = {
    ...manifestAt(directory),
    verification: [{ command: "fixture verify" }],
  } as TuiWorkerManifest;
  const store = new TuiWorkerStore(directory);
  store.writeManifest(manifest);
  const jobId = `job-${"a".repeat(24)}`;
  let releaseStart!: () => void;
  const blocked = new Promise<void>((resolve) => {
    releaseStart = resolve;
  });
  const jobs = {
    async start() {
      await blocked;
      return { details: { job_id: jobId } };
    },
    async resolve() {
      return jobId;
    },
    async attest() {
      return true;
    },
    async execute(_id: string, params: any) {
      return params.action === "reap"
        ? { isError: false }
        : {
            details: {
              job_id: jobId,
              status: "completed",
              exit_code: 0,
              streams: { available: true, stdout: "ok\\n", stderr: "" },
            },
          };
    },
  };
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    verificationCwd: () => cwd,
    verificationJobs: () => jobs,
    send() {},
    abort() {},
    shutdown() {},
  });
  try {
    await server.start();
    const started = await callTuiWorker(
      manifest,
      { operation: "verify" },
      { requestId: "slow-verify" },
    );
    assert.equal(started.ok, true);
    assert.equal(started.receipt, "accepted");
    const status = await callTuiWorker(manifest, { operation: "status" }, { timeoutMs: 1000 });
    assert.equal(status.ok, true);
    assert.equal((status.data as any).verification.status, "checking");
    const cancel = callTuiWorker(manifest, { operation: "cancel" }, { timeoutMs: 5000 });
    await new Promise((resolve) => setImmediate(resolve));
    const whileCancelling = await callTuiWorker(
      manifest,
      { operation: "status" },
      { timeoutMs: 1000 },
    );
    assert.equal(
      whileCancelling.ok,
      true,
      "status remains responsive while cancellation awaits verification cleanup",
    );
    const cancelled = await Promise.race([
      cancel,
      new Promise((resolve) => setTimeout(() => resolve(undefined), 100)),
    ]);
    assert.ok(cancelled, "cancel acknowledges promptly without waiting for the slow gate start");
    assert.equal(cancelled.ok, true);
    assert.equal((cancelled.data as any).verificationCancellationPending, true);
    releaseStart();
    await server["verificationFlight" as any];
    const afterCleanup = await callTuiWorker(manifest, { operation: "status" });
    assert.equal((afterCleanup.data as any).verification.status, "cancelled");
  } finally {
    releaseStart();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  "activity aborts verification before deferred start without dispatching any " + "gate",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-worker-verify-deferred-abort-"));
    const cwd = join(directory, "workspace");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(cwd);
    const manifest = {
      ...manifestAt(directory),
      verification: [{ command: "fixture verify" }],
    } as TuiWorkerManifest;
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifest);
    let starts = 0;
    const jobs = {
      async start() {
        starts++;
        return { details: { job_id: `job-${"a".repeat(24)}` } };
      },
      async resolve() {
        return null;
      },
      async attest() {
        return true;
      },
      async execute() {
        throw new Error("no job should have been dispatched");
      },
    };
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      verificationCwd: () => cwd,
      verificationJobs: () => jobs,
      send() {},
      abort() {},
      shutdown() {},
    });
    try {
      await server.start();
      assert.equal(server.beginVerification().status, "checking");
      server.running(true);
      await new Promise((resolve) => setImmediate(resolve));
      await server["verificationFlight" as any];
      assert.equal(
        starts,
        0,
        "superseded deferred verification must not dispatch with a replacement controller",
      );
      assert.equal(server.getVerificationSummary().status, "cancelled");
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "configured verification failure blocks delivered notification; forced reap audits only a " +
    "completed verification bypass",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-worker-verify-reap-"));
    const cwd = join(directory, "workspace");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(cwd);
    const manifest = {
      ...manifestAt(directory),
      verification: [{ command: "fixture verify" }],
    } as TuiWorkerManifest;
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifest);
    const jobId = `job-${"a".repeat(24)}`;
    let starts = 0,
      cleanupCalls = 0,
      shutdowns = 0,
      releaseStart!: () => void;
    let hold = true;
    const blockedStart = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const jobs = {
      async start() {
        starts++;
        if (hold) await blockedStart;
        return { details: { job_id: jobId } };
      },
      async resolve() {
        return jobId;
      },
      async attest() {
        return true;
      },
      async execute(_id: string, params: any) {
        return params.action === "reap"
          ? { isError: false }
          : {
              details: {
                job_id: jobId,
                status: "completed",
                exit_code: 7,
                streams: { available: true, stdout: "failed\\n", stderr: "" },
              },
            };
      },
    };
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      verificationCwd: () => cwd,
      verificationJobs: () => jobs,
      async prepareJobReap(preserve: (report: unknown) => Promise<void>) {
        cleanupCalls++;
        await preserve({ jobs: [] });
        return () => {};
      },
      send() {},
      abort() {},
      shutdown() {
        shutdowns++;
      },
    });
    const outcome = {
      version: 1,
      state: "delivered",
      summary: "Claimed delivery",
      acceptance: [{ criterion: "fixture", status: "passed", evidence: "model" }],
      artifacts: [],
      remaining: [],
    };
    try {
      await server.start();
      server.running(true);
      const pending = server.outcome(outcome);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(starts, 1, "delivered tool call dispatches verification immediately");
      assert.equal(
        store.readState().events.filter((event) => event.kind === "outcome").length,
        0,
        "delivered notification waits for verification",
      );
      releaseStart();
      hold = false;
      await pending;
      assert.equal(server.getVerificationSummary().status, "failed");
      assert.equal(store.readState().events.filter((event) => event.kind === "outcome").length, 1);
      assert.equal(
        store.readState().events.filter((event) => event.kind === "verification_settled").length,
        1,
      );
      server.settled({ assistant: { stopReason: "stop" } });
      const normal = await callTuiWorker(manifest, { operation: "prepare_reap" });
      assert.equal(normal.ok, false, "failed current gates block normal reap");
      assert.equal(cleanupCalls, 0);
      assert.equal(store.readState().sealed, false);
      // Even a force request must not bypass ordinary child-local job cleanup safety.
      server["adapter" as any].prepareJobReap = async () => {
        cleanupCalls++;
        throw new Error("active local job");
      };
      const forcedBlocked = await callTuiWorker(manifest, {
        operation: "prepare_reap",
        force: true,
        reason: "retain failed worker",
      });
      assert.equal(forcedBlocked.ok, false);
      assert.equal(store.readState().sealed, false);
      assert.equal(cleanupCalls, 1);
      assert.equal(shutdowns, 0);
      assert.equal(
        store.readState().verificationBypasses?.length ?? 0,
        0,
        "a refused reap must not be recorded as an executed bypass",
      );
      const status = await callTuiWorker(manifest, { operation: "status" });
      assert.equal((status.data as any).accepted_delivery, false);
      assert.equal((status.data as any).verification.status, "failed");
      server["adapter" as any].prepareJobReap = async (
        preserve: (report: unknown) => Promise<void>,
      ) => {
        cleanupCalls++;
        await preserve({ jobs: [] });
        return () => {};
      };
      const forceOperation = {
        operation: "prepare_reap" as const,
        force: true,
        reason: "retain failed worker",
      };
      const forceRequestId = workerRequest(manifest, forceOperation, "force-clean").requestId;
      const forced = await callTuiWorker(manifest, forceOperation, {
        requestId: forceRequestId,
      });
      assert.equal(forced.ok, true);
      assert.equal(cleanupCalls, 2);
      const audit = store.readState().verificationBypasses;
      assert.equal(audit?.length, 1);
      assert.equal(audit?.[0].reason, "retain failed worker");
      assert.equal(
        store.readState().verification?.status,
        "failed",
        "force bypass does not turn failed verification into a pass",
      );
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "authenticated live conversation stream reports tool start then authoritative " + "completion",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-live-conversation-"));
    const manifest = manifestAt(directory),
      store = new TuiWorkerStore(directory);
    store.writeManifest(manifest);
    const server = new TuiWorkerServer(store, {
      isIdle: () => false,
      send() {},
      abort() {},
      shutdown() {},
    });
    try {
      await server.start();
      server.running(true);
      // Actual Codex IDs include both call and function-call IDs separated by '|'.
      const toolCallId =
        "call_0a704f3dde69491bb6bd655fd9c8c8fd|" +
        "fc_02f41ccd1e450f68016addf8f6e84c819194af859e3b489076";
      server.conversationTool("start", {
        toolCallId,
        name: "read",
        arguments: { path: "README.md" },
      });
      const startReply = await callTuiWorker(manifest, { operation: "events", afterSequence: 0 });
      const startEvents = validateLiveEvents(startReply, manifest, 0);
      assert.ok(
        startEvents.some(
          (event) =>
            event.kind === "conversation_tool_start" &&
            (event.data as any).toolCallId === toolCallId,
        ),
      );
      server.conversationTool("end", { toolCallId, name: "read", result: { text: "done" } });
      const statusReply = await callTuiWorker(manifest, { operation: "status" });
      assert.equal(validateLiveStatus(statusReply, manifest)?.active, true);
      const endReply = await callTuiWorker(manifest, {
        operation: "events",
        afterSequence: startReply.sequence,
      });
      const endEvents = validateLiveEvents(endReply, manifest, startReply.sequence);
      assert.deepEqual(
        endEvents.map((event) => [(event.data as any)?.toolCallId, (event.data as any)?.status]),
        [[toolCallId, "completed"]],
      );
      const code = 'const logLevel = "λ🚀";\nconst literal = \'{"content":[1,2]}\';\n'.repeat(100);
      server.conversationTool("end", {
        toolCallId: "long-read",
        name: "read",
        result: { content: [{ type: "text", text: code }] },
      });
      const clippedReply = await callTuiWorker(manifest, {
        operation: "events",
        afterSequence: endReply.sequence,
      });
      const clipped = (
        validateLiveEvents(clippedReply, manifest, endReply.sequence)[0]?.data as any
      ).result;
      assert.equal(clipped.truncated, true);
      assert.equal(clipped.normalized, true);
      assert.ok(code.startsWith(clipped.preview));
      assert.ok(clipped.preview.includes("\n"));
      assert.ok(!clipped.preview.includes('"type":"text"'));
      assert.ok(!clipped.preview.includes("\ufffd"));
      assert.ok(Buffer.byteLength(JSON.stringify(clipped)) <= 2048);
      const result = {
        content: [{ type: "text", text: "original running prose" }],
        details: {
          job_id: "job-2083c71f9e35e537555f2506",
          status: "running",
          name: "Ready repaired Accounts repeat proof",
          action: "start",
          capability: "private",
        },
      };
      server.conversationTool("end", { toolCallId: "job", name: "background_job", result });
      const jobsReply = await callTuiWorker(manifest, {
        operation: "events",
        afterSequence: clippedReply.sequence,
      });
      const job = validateLiveEvents(jobsReply, manifest, clippedReply.sequence)[0].data;
      assert.deepEqual(job.toolPresentation, extractToolPresentation("background_job", result));
      assert.equal(job.result, "original running prose");
      assert.throws(() =>
        validateLiveEvents(jobsReply, { ...manifest, workerEpoch: "wrong" }, clippedReply.sequence),
      );
      const largeArguments = { command: "echo " + "safe ".repeat(900) };
      server.conversationTool("start", {
        toolCallId: "long-shell",
        name: "bash",
        arguments: largeArguments,
      });
      const shellReply = await callTuiWorker(manifest, {
        operation: "events",
        afterSequence: jobsReply.sequence,
      });
      const shell = validateLiveEvents(shellReply, manifest, jobsReply.sequence)[0].data;
      assert.deepEqual(shell.toolArguments, largeArguments);
      assert.notDeepEqual(shell.arguments, largeArguments);
      assert.equal(shell.arguments.truncated, true);
      assert.deepEqual(
        validateToolPresentationArguments(shell.name, shell.toolArguments),
        largeArguments,
      );
      assert.equal(validateToolPresentationArguments("read", shell.toolArguments), undefined);
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "routine continuation is durably single-use and interventions win before " + "dispatch",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-continuation-"));
    const store = new TuiWorkerStore(directory),
      manifest = manifestAt(directory);
    store.writeManifest(manifest);
    let authority = true;
    const adapter = {
      isIdle: () => true,
      canRun: () => authority,
      send() {},
      abort() {},
      shutdown() {},
    };
    let server = new TuiWorkerServer(store, adapter);
    const partial = {
      version: 1,
      state: "partial",
      summary: "Routine tests remain",
      acceptance: [],
      artifacts: [],
      remaining: ["test"],
      next_action: "Run tests",
      continuation: "routine",
    };
    try {
      server.running(true);
      server.outcome(partial);
      authority = false;
      assert.equal(server.claimAutoContinuation(), undefined);
      authority = true;
      assert.ok(server.claimAutoContinuation());
      assert.equal(store.readState().autoContinuation?.used, true);
      assert.equal(store.readState().lastOutcome, undefined);
      assert.equal(store.readState().lastReport, undefined, "no intermediate completion published");
      assert.equal(server.claimAutoContinuation(), undefined);
      await server.close();
      server = new TuiWorkerServer(store, adapter);
      server.running(true);
      server.outcome(partial);
      assert.equal(server.claimAutoContinuation(), undefined, "reload must not replenish budget");
      server.settled({ final: "Only final result" });
      const settledSequence = store.readState().sequence,
        report = store.readState().lastReport;
      server.settled({ final: "Duplicate boundary" });
      assert.equal(
        store.readState().sequence,
        settledSequence,
        "duplicate settled event must not wake parent twice",
      );
      assert.equal(store.readState().lastReport, report);
      await server.close();
      server = new TuiWorkerServer(store, adapter);
      server.settled({ final: "Reload replay" });
      assert.equal(store.readState().sequence, settledSequence);
      // A fresh explicit assignment is a new worker state, not a repeated report.
      store.writeState({
        version: 1,
        sequence: 0,
        active: false,
        sealed: false,
        phase: "ready",
        receipts: {},
        events: [],
      });
      server = new TuiWorkerServer(store, adapter);
      server.running(true);
      server.outcome(partial);
      await server.handle(workerRequest(manifest, { operation: "cancel" }, "cancel"));
      assert.equal(server.claimAutoContinuation(), undefined);
      assert.equal(store.readState().autoContinuation?.inhibited, true);
      await server.close();
      server = new TuiWorkerServer(store, adapter);
      server.running(true);
      server.outcome(partial);
      assert.equal(
        server.claimAutoContinuation(),
        undefined,
        "cancel inhibition survives reload and new outcomes",
      );
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("initial enqueue preserves routine continuation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-initial-enqueue-continuation-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let releaseJobs!: () => void;
  let jobsStarted!: () => void;
  let sends = 0;
  const jobsGate = new Promise<void>((resolve) => (releaseJobs = resolve));
  const started = new Promise<void>((resolve) => (jobsStarted = resolve));
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    jobs: async () => {
      jobsStarted();
      await jobsGate;
      return { jobs: [] };
    },
    send: () => {
      sends++;
    },
    abort() {},
    shutdown() {},
  });
  const heldControl = workerRequest(
    manifest,
    { operation: "jobs", params: { action: "list" } },
    "hold-initial-dispatch",
  );
  const initialPrompt = workerRequest(
    manifest,
    { operation: "prompt", mode: "steer", message: "start assignment", acknowledgment: "enqueue" },
    "initial-assignment",
  );
  try {
    const held = server.handle(heldControl);
    await started;
    const queued = await server.handle(initialPrompt);
    assert.equal(queued.receipt, "queued");
    assert.equal(server.state.phase, "ready");
    assert.deepEqual(server.state.autoContinuation, { used: false, inhibited: false });
    releaseJobs();
    await held;
    const dispatched = await waitForPromptReceipt(() => server.handle(initialPrompt));
    assert.equal(dispatched.receipt, "accepted");
    assert.equal(sends, 1);
    server.outcome({
      version: 1,
      state: "partial",
      summary: "Routine work remains",
      acceptance: [],
      artifacts: [],
      remaining: ["test"],
      next_action: "Run the test suite",
      continuation: "routine",
    });
    assert.ok(server.claimAutoContinuation());
    assert.deepEqual(server.state.autoContinuation, { used: true, inhibited: false });
  } finally {
    releaseJobs();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const idleOnly of [false, true]) {
  test(`cancelled worker refuses killed-job exit wakes with idleOnly ${idleOnly}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-worker-cancel-wake-"));
    const store = new TuiWorkerStore(directory);
    const manifest = manifestAt(directory);
    store.writeManifest(manifest);
    let duringCleanup: boolean | undefined;
    let sends = 0;
    const adapter = {
      isIdle: () => true,
      send() {
        sends++;
      },
      abort() {},
      shutdown() {},
      async cancelOwnedJobs() {
        duringCleanup = server.running(true, true);
        return 1;
      },
    };
    let server = new TuiWorkerServer(store, adapter);
    try {
      server.running(true);
      server.settled({ final: "retained report" });
      const report = server.state.lastReport;
      const response = await server.handle(
        workerRequest(
          manifest,
          { operation: "cancel", ...(idleOnly ? { idleOnly: true as const } : {}) },
          "cancel-before-exit",
        ),
      );
      assert.equal(response.ok, true);
      const sequence = server.state.sequence;
      assert.equal(server.running(true, true), false);
      assert.equal(duringCleanup, false);
      assert.equal(server.state.sequence, sequence);
      assert.equal(server.state.active, false);
      assert.equal(server.state.lastReport, report);
      assert.equal(server.state.parentCancelledIdle, idleOnly ? true : undefined);
      assert.equal(server.state.turnsCancelled, true);
      await server.close();
      server = new TuiWorkerServer(store, adapter);
      assert.equal(server.running(true, true), false, "reload must retain cancellation");
      const resumed = await server.handle(
        workerRequest(manifest, { operation: "user_prompt", message: "Continue" }, "resume"),
      );
      assert.equal(resumed.ok, true);
      assert.equal(sends, 1);
      assert.equal(server.state.active, true);
      assert.equal(server.state.parentCancelledIdle, undefined);
      assert.equal(server.state.turnsCancelled, undefined);
      assert.equal(server.running(true, true), true);
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("worker cancellation waits for owned-job cleanup and reports its count", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-cancel-jobs-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let finishCleanup!: () => void;
  let cleanupStarted = false;
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {},
    shutdown() {},
    cancelOwnedJobs: async () => {
      cleanupStarted = true;
      await new Promise<void>((resolve) => {
        finishCleanup = resolve;
      });
      return 2;
    },
  });
  try {
    const cancellation = server.handle(
      workerRequest(manifest, { operation: "cancel" }, "cancel-jobs"),
    );
    while (!cleanupStarted) await new Promise((resolve) => setTimeout(resolve, 1));
    let completed = false;
    void cancellation.then(() => {
      completed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal(completed, false, "worker cancel returned before owned-job cleanup finished");
    finishCleanup();
    const response = await cancellation;
    assert.equal(response.ok, true);
    assert.equal((response.data as any).cancelledJobs, 2);
  } finally {
    finishCleanup?.();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("cancel stops owned jobs and fails queued parent prompts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-cancel-queued-prompt-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let releaseJobs!: () => void;
  let jobsStarted!: () => void;
  let sends = 0;
  let cleanups = 0;
  const jobsGate = new Promise<void>((resolve) => (releaseJobs = resolve));
  const started = new Promise<void>((resolve) => (jobsStarted = resolve));
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    jobs: async () => {
      jobsStarted();
      await jobsGate;
      return { jobs: [] };
    },
    send: () => {
      sends++;
    },
    abort() {},
    shutdown() {},
    cancelOwnedJobs: async () => {
      cleanups++;
      return 2;
    },
  });
  const promptRequest = workerRequest(
    manifest,
    { operation: "prompt", mode: "steer", message: "continue", acknowledgment: "enqueue" },
    "cancel-queued-prompt",
  );
  try {
    const held = server.handle(
      workerRequest(manifest, { operation: "jobs", params: { action: "list" } }, "hold-cancel"),
    );
    await started;
    assert.equal((await server.handle(promptRequest)).receipt, "queued");
    // A verification flight is one legitimate cancellation path that bypasses the mutation queue.
    (server as any).verificationFlight = Promise.resolve();
    const cancelled = await server.handle(
      workerRequest(manifest, { operation: "cancel" }, "cancel-parent-with-queued-prompt"),
    );
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    assert.equal((cancelled.data as any).cancelledJobs, 2);
    assert.equal(cleanups, 1);
    (server as any).verificationFlight = undefined;
    releaseJobs();
    await held;
    const prompt = await waitForPromptReceipt(() => server.handle(promptRequest));
    assert.equal(prompt.ok, false);
    assert.equal(prompt.receipt, "failed");
    assert.equal(prompt.data?.status, "not_dispatched");
    assert.equal(sends, 0, "cancellation must prevent the queued prompt from dispatching");
  } finally {
    releaseJobs();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a second queued prompt in ready phase inhibits initial routine continuation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-second-enqueue-continuation-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let releaseJobs!: () => void;
  let jobsStarted!: () => void;
  const jobsGate = new Promise<void>((resolve) => (releaseJobs = resolve));
  const started = new Promise<void>((resolve) => (jobsStarted = resolve));
  let sends = 0;
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    jobs: async () => {
      jobsStarted();
      await jobsGate;
      return { jobs: [] };
    },
    send: () => {
      sends++;
    },
    abort() {},
    shutdown() {},
  });
  const heldControl = workerRequest(
    manifest,
    { operation: "jobs", params: { action: "list" } },
    "hold-second-dispatch",
  );
  const firstPrompt = workerRequest(
    manifest,
    { operation: "prompt", mode: "steer", message: "start assignment", acknowledgment: "enqueue" },
    "first-assignment-prompt",
  );
  const secondPrompt = workerRequest(
    manifest,
    { operation: "prompt", mode: "steer", message: "change course", acknowledgment: "enqueue" },
    "second-parent-prompt",
  );
  try {
    const held = server.handle(heldControl);
    await started;
    assert.equal((await server.handle(firstPrompt)).receipt, "queued");
    assert.deepEqual(server.state.autoContinuation, { used: false, inhibited: false });
    assert.equal(server.state.phase, "ready");
    assert.equal((await server.handle(secondPrompt)).receipt, "queued");
    assert.deepEqual(server.state.autoContinuation, { used: false, inhibited: true });
    assert.equal(server.state.phase, "ready", "both prompt receipts were queued before execution");
    releaseJobs();
    await held;
    const first = await waitForPromptReceipt(() => server.handle(firstPrompt));
    const second = await waitForPromptReceipt(() => server.handle(secondPrompt));
    assert.equal(first.receipt, "accepted");
    assert.equal(second.receipt, "accepted");
    assert.equal(sends, 2);
    assert.deepEqual(server.state.autoContinuation, { used: false, inhibited: true });
  } finally {
    releaseJobs();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("idle-only cancellation also cleans owned background jobs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-idle-cancel-jobs-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let cleanups = 0;
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {},
    shutdown() {},
    cancelOwnedJobs: async () => {
      cleanups++;
      return 1;
    },
  });
  try {
    const response = await server.handle(
      workerRequest(manifest, { operation: "cancel", idleOnly: true }, "idle-cancel-jobs"),
    );
    assert.equal(response.ok, true);
    assert.equal(cleanups, 1);
    assert.equal((response.data as any).cancelledJobs, 1);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("worker cancellation reports owned-job cleanup failures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-cancel-job-failure-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {},
    shutdown() {},
    cancelOwnedJobs: async () => {
      throw new Error("job cancellation not confirmed");
    },
  });
  try {
    const response = await server.handle(
      workerRequest(manifest, { operation: "cancel" }, "cancel-job-failure"),
    );
    assert.equal(response.ok, false);
    assert.equal(response.code, "cancel_incomplete");
    assert.equal(response.receipt, "failed");
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  "cancel intent inhibits continuation before asynchronous queue clearing; failed persistence " +
    "fails closed",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-continuation-race-"));
    const store = new TuiWorkerStore(directory),
      manifest = manifestAt(directory);
    store.writeManifest(manifest);
    let release!: () => void,
      started!: () => void,
      aborts = 0;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const adapter = {
      isIdle: () => true,
      send() {},
      abort() {
        aborts++;
      },
      shutdown() {},
      clearQueue() {
        started();
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    };
    const server = new TuiWorkerServer(store, adapter);
    try {
      server.running(true);
      server.outcome({
        version: 1,
        state: "partial",
        summary: "Routine work",
        acceptance: [],
        artifacts: [],
        remaining: ["test"],
        next_action: "test",
        continuation: "routine",
      });
      const cancelling = server.handle(
        workerRequest(manifest, { operation: "cancel" }, "cancel-race"),
      );
      await entered;
      assert.equal(
        server.claimAutoContinuation(),
        undefined,
        "cancel must win while clearQueue is pending",
      );
      assert.equal(store.readState().autoContinuation?.inhibited, true);
      release();
      await cancelling;
      assert.equal(aborts, 1);
      // Persistence failure before a boundary reservation must never dispatch.
      server.state.autoContinuation = undefined;
      const originalWrite = store.writeState.bind(store);
      store.writeState = () => {
        throw new Error("disk failed");
      };
      assert.throws(() => server.claimAutoContinuation(), Error);
      assert.equal(server.sealed, true);
      assert.equal(server.claimAutoContinuation(), undefined);
      store.writeState = originalWrite;
    } finally {
      release?.();
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("queued prompts count as controller activity, not worker execution", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-queued-stop-proof-"));
  const store = new TuiWorkerStore(directory);
  const manifest = { ...manifestAt(directory), acceptance: ["done"] };
  store.writeManifest(manifest);
  let releaseJobs!: () => void;
  let jobsStarted!: () => void;
  let idle = true;
  const jobsGate = new Promise<void>((resolve) => (releaseJobs = resolve));
  const started = new Promise<void>((resolve) => (jobsStarted = resolve));
  const server = new TuiWorkerServer(store, {
    isIdle: () => idle,
    jobs: async () => {
      jobsStarted();
      await jobsGate;
      return { jobs: [] };
    },
    send: () => {
      idle = false;
    },
    abort() {},
    shutdown() {},
  });
  const promptRequest = workerRequest(
    manifest,
    { operation: "prompt", mode: "steer", message: "continue", acknowledgment: "enqueue" },
    "queued-stop-proof",
  );
  try {
    server.running(true);
    await server.outcome({
      version: 1,
      state: "delivered",
      summary: "Completed work",
      acceptance: [{ criterion: "done", status: "passed", evidence: "done" }],
      artifacts: [],
      remaining: [],
    });
    server.settled({ assistant: { stopReason: "stop", content: [] } });
    const before = await server.handle(
      workerRequest(manifest, { operation: "status" }, "before-queue"),
    );
    assert.equal(before.data?.accepted_delivery, true);

    const held = server.handle(
      workerRequest(manifest, { operation: "jobs", params: { action: "list" } }, "hold-control"),
    );
    await started;
    const queued = await server.handle(promptRequest);
    assert.equal(queued.receipt, "queued");
    const snapshot = await server.handle(
      workerRequest(manifest, { operation: "status" }, "queued-status"),
    );
    assert.equal(
      snapshot.data?.active,
      true,
      "queued controller work must prevent idle stop proof",
    );
    assert.equal(snapshot.data?.worker_finished, true, "queueing must not claim Pi execution");
    assert.equal(snapshot.data?.phase, "settled", "queueing must not rewrite the Pi phase");
    assert.equal(snapshot.data?.accepted_delivery, false);

    releaseJobs();
    await held;
    assert.equal(
      (await waitForPromptReceipt(() => server.handle(promptRequest))).receipt,
      "accepted",
    );
  } finally {
    releaseJobs();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("queued Goal prompt is refused if the assigned Goal pauses before dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-paused-goal-"));
  const assignment = {
    entryId: "11111111-1111-4111-8111-111111111111",
    policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    goalTools: ["goal_manage", "goal_complete", "goal_blocked", "goal_wait", "update_progress"],
  };
  const store = new TuiWorkerStore(directory);
  const manifest = {
    ...manifestAt(directory),
    assignedGoal: assignment,
    tools: assignment.goalTools,
  };
  store.writeManifest(manifest);
  let goalStatus = "active";
  let releaseJobs!: () => void;
  let jobsStarted!: () => void;
  let sends = 0;
  const jobsGate = new Promise<void>((resolve) => (releaseJobs = resolve));
  const started = new Promise<void>((resolve) => (jobsStarted = resolve));
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    goalState: () => ({ entryId: assignment.entryId, status: goalStatus }),
    jobs: async () => {
      jobsStarted();
      await jobsGate;
      return { jobs: [] };
    },
    send: () => {
      sends++;
    },
    abort() {},
    shutdown() {},
  });
  const promptRequest = workerRequest(
    manifest,
    { operation: "prompt", mode: "steer", message: "continue Goal", acknowledgment: "enqueue" },
    "paused-goal-prompt",
  );
  try {
    const held = server.handle(
      workerRequest(
        manifest,
        { operation: "jobs", params: { action: "list" } },
        "hold-goal-control",
      ),
    );
    await started;
    assert.equal((await server.handle(promptRequest)).receipt, "queued");
    goalStatus = "paused";
    releaseJobs();
    await held;
    const final = await waitForPromptReceipt(() => server.handle(promptRequest));
    assert.equal(final.ok, false);
    assert.equal(final.receipt, "failed");
    assert.equal(final.code, "unavailable");
    assert.equal(sends, 0, "paused Goal prompt must not reach the Pi adapter");
    const event = server.state.events.findLast((item) => item.kind === "notification");
    assert.ok(event, "non-dispatch must notify the parent");
    const notification = readPrivateJson((event.data as any).artifact) as any;
    assert.equal(notification.prompt_request_id, promptRequest.requestId);
    assert.equal(notification.prompt_delivery, "not_dispatched");
  } finally {
    releaseJobs();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("enqueue capability discovery does not wait for active job snapshots", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-capability-jobs-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let releaseJobs!: () => void;
  let jobsStarted!: () => void;
  let releaseActiveJobs!: () => void;
  let activeJobsStarted!: () => void;
  const jobsGate = new Promise<void>((resolve) => (releaseJobs = resolve));
  const jobsEntered = new Promise<void>((resolve) => (jobsStarted = resolve));
  const activeJobsGate = new Promise<void>((resolve) => (releaseActiveJobs = resolve));
  const activeJobsEntered = new Promise<void>((resolve) => (activeJobsStarted = resolve));
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    jobs: async () => {
      jobsStarted();
      await jobsGate;
      return { jobs: [] };
    },
    activeJobs: async () => {
      activeJobsStarted();
      await activeJobsGate;
      return 0;
    },
    send() {},
    abort() {},
    shutdown() {},
  });
  try {
    await server.start();
    const status = server.handle(workerRequest(manifest, { operation: "status" }, "held-status"));
    await activeJobsEntered;
    const heldControl = server.handle(
      workerRequest(manifest, { operation: "jobs", params: { action: "list" } }, "held-jobs"),
    );
    await jobsEntered;
    const prompt = await callTuiWorker(
      manifest,
      { operation: "prompt", mode: "steer", message: "continue" },
      { requestId: "capability-independent-prompt", enqueueAck: true, timeoutMs: 1000 },
    );
    assert.equal(prompt.ok, true);
    assert.equal(prompt.receipt, "queued");
    releaseJobs();
    releaseActiveJobs();
    await status;
    await heldControl;
    assert.equal(
      (
        await callTuiWorker(
          manifest,
          { operation: "prompt", mode: "steer", message: "continue" },
          { requestId: "capability-independent-prompt", enqueueAck: true },
        )
      ).receipt,
      "accepted",
    );
  } finally {
    releaseJobs();
    releaseActiveJobs();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("enqueue negotiation falls back to one legacy prompt on older workers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-legacy-negotiation-"));
  const manifest = { ...manifestAt(directory), controlSocket: join(directory, "legacy.sock") };
  const requests: any[] = [];
  const legacy = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(10);
      if (newline < 0) return;
      const request = JSON.parse(buffer.subarray(0, newline).toString("utf8"));
      requests.push(request);
      const response =
        request.operation === "capabilities"
          ? {
              protocol: 1,
              requestId: request.requestId,
              workerEpoch: request.workerEpoch,
              ok: false,
              code: "invalid",
              message: "Unsupported operation",
            }
          : {
              protocol: 1,
              requestId: request.requestId,
              workerEpoch: request.workerEpoch,
              ok: true,
              receipt: "accepted",
              sequence: 7,
            };
      socket.end(`${JSON.stringify(response)}\n`);
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      legacy.once("error", reject);
      legacy.listen(manifest.controlSocket, () => {
        legacy.removeListener("error", reject);
        resolve();
      });
    });
    const response = await callTuiWorker(
      manifest,
      { operation: "prompt", mode: "steer", message: "legacy" },
      { requestId: "legacy-prompt", enqueueAck: true },
    );
    assert.equal(response.ok, true);
    assert.equal(response.receipt, "accepted");
    assert.equal(requests.filter((request) => request.operation === "prompt").length, 1);
    assert.equal(requests[0].operation, "capabilities");
    assert.equal(Object.hasOwn(requests[1], "acknowledgment"), false);
  } finally {
    await new Promise<void>((resolve) => legacy.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("a compaction longer than the frame timeout still gets its receipt (#679)", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-slow-compact-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    compact: async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    },
    abort() {},
    shutdown() {},
  });
  server.frameTimeoutMs = 150;
  try {
    await server.start();
    const response = await callTuiWorker(
      manifest,
      { operation: "compact" },
      { requestId: "resume-compact:slow", timeoutMs: 5000 },
    );
    assert.equal(response.ok, true);
    assert.equal(response.receipt, "applied");
    assert.ok(server.state.receipts["model:resume-compact:slow"]?.response);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("prompt receipt is returned while a preceding control operation is held", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-held-control-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let releaseCompact!: () => void;
  let compactStarted!: () => void;
  const compactGate = new Promise<void>((resolve) => (releaseCompact = resolve));
  const started = new Promise<void>((resolve) => (compactStarted = resolve));
  let sends = 0;
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    send: () => {
      sends++;
    },
    compact: async () => {
      compactStarted();
      await compactGate;
    },
    abort() {},
    shutdown() {},
  });
  try {
    await server.start();
    const compact = callTuiWorker(manifest, { operation: "compact" }, { requestId: "held" });
    await started;
    const capabilities = await callTuiWorker(manifest, { operation: "status" });
    // Main has no capability field. The held-control invariant below still runs there.
    const enqueueSupported = (capabilities.data as any).capabilities?.promptEnqueueAck;
    if (enqueueSupported !== undefined) assert.equal(enqueueSupported, true);
    const prompt = await callTuiWorker(
      manifest,
      { operation: "prompt", mode: "steer", message: "continue" },
      { requestId: "queued-prompt", timeoutMs: 3000, enqueueAck: true },
    ).catch((error) => {
      throw new Error("Prompt enqueue acknowledgement failed", { cause: error });
    });
    assert.equal(prompt.ok, true);
    assert.equal(prompt.receipt, "queued");
    assert.equal(prompt.sequence, server.state.sequence);
    assert.equal(server.state.events.at(-1)?.kind, "prompt_queued");
    assert.equal(server.state.autoContinuation?.inhibited, true);
    const receiptCount = Object.keys(server.state.receipts).length;
    const queuedLookup = await callTuiWorker(manifest, {
      operation: "receipt",
      targetRequestId: "queued-prompt",
    });
    assert.equal(queuedLookup.ok, true);
    assert.equal((queuedLookup.data as any).found, true);
    assert.equal((queuedLookup.data as any).receipt.receipt, "queued");
    assert.equal(
      Object.keys(server.state.receipts).length,
      receiptCount,
      "lookup must be read-only",
    );
    const missingLookup = await callTuiWorker(manifest, {
      operation: "receipt",
      targetRequestId: "unknown-prompt",
    });
    assert.equal((missingLookup.data as any).found, false);
    const forgedLookup = await callTuiWorker(
      { ...manifest, controlToken: "0".repeat(64) },
      { operation: "receipt", targetRequestId: "queued-prompt" },
    );
    assert.equal(forgedLookup.ok, false);
    assert.equal(forgedLookup.code, "unauthorized");
    assert.equal(sends, 0, "prompt side effects must remain serialized behind the held operation");
    const { awaitTuiWorkerPromptDispatch } = await import("./tui-worker-client.ts");
    let dispatchFinished = false;
    const dispatchReceipt = awaitTuiWorkerPromptDispatch(manifest, prompt).then((receipt) => {
      dispatchFinished = true;
      return receipt;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(dispatchFinished, false, "response waiting must first wait for real dispatch");
    const conflict = await callTuiWorker(
      manifest,
      { operation: "prompt", mode: "steer", message: "different" },
      { requestId: "queued-prompt", enqueueAck: true, timeoutMs: 3000 },
    );
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, "invalid", "same request ID must reject conflicting payload");
    const unauthenticated = await callTuiWorker(
      { ...manifest, controlToken: "0".repeat(64) },
      { operation: "prompt", mode: "steer", message: "forged" },
      { requestId: "forged-prompt", enqueueAck: true, timeoutMs: 3000 },
    );
    assert.equal(unauthenticated.ok, false);
    assert.equal(unauthenticated.code, "unauthorized");
    const cancellation = callTuiWorker(manifest, { operation: "cancel" });
    releaseCompact();
    assert.equal((await compact).ok, true);
    assert.equal((await cancellation).ok, true);
    const deadline = Date.now() + 1000;
    while (sends === 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(sends, 1);
    assert.equal((await dispatchReceipt).receipt, "accepted");
    const completedLookup = await callTuiWorker(manifest, {
      operation: "receipt",
      targetRequestId: "queued-prompt",
    });
    assert.equal((completedLookup.data as any).receipt.receipt, "accepted");
    assert.equal(
      (
        await callTuiWorker(
          manifest,
          { operation: "prompt", mode: "steer", message: "continue" },
          { requestId: "queued-prompt", enqueueAck: true },
        )
      ).receipt,
      "accepted",
    );
  } finally {
    releaseCompact();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("prompt submitted during reap is explicitly refused and not dispatched", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-reap-queue-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let releaseReap!: () => void;
  let reapStarted!: () => void;
  const reapGate = new Promise<void>((resolve) => (releaseReap = resolve));
  const started = new Promise<void>((resolve) => (reapStarted = resolve));
  let sends = 0;
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    send: () => {
      sends++;
    },
    prepareJobReap: async (preserve) => {
      await preserve({ jobs: [] });
      reapStarted();
      await reapGate;
      return () => {};
    },
    abort() {},
    shutdown() {},
  });
  try {
    await server.start();
    const reap = callTuiWorker(manifest, { operation: "prepare_reap" });
    await started;
    const promptOperation = {
      operation: "prompt" as const,
      mode: "steer" as const,
      message: "late",
    };
    const prompt = await callTuiWorker(manifest, promptOperation, {
      requestId: "during-reap",
      enqueueAck: true,
    });
    assert.equal(prompt.ok, false);
    assert.equal(prompt.code, "sealed");
    releaseReap();
    const reapResult = await reap;
    assert.equal(reapResult.ok, true, JSON.stringify(reapResult));
    const retry = await callTuiWorker(manifest, promptOperation, {
      requestId: "during-reap",
      enqueueAck: true,
    });
    assert.equal(retry.ok, false);
    assert.equal(retry.code, "sealed");
    assert.equal(sends, 0, "a prompt refused during reap must never be dispatched");
    assert.equal((await queuedPromptFailures(server)).length, 0);
  } finally {
    releaseReap();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("queued prompt persistence failure stays observed and never replays", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-queued-persist-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let releaseCompact!: () => void;
  let compactStarted!: () => void;
  let sent!: () => void;
  const compactGate = new Promise<void>((resolve) => (releaseCompact = resolve));
  const started = new Promise<void>((resolve) => (compactStarted = resolve));
  const dispatched = new Promise<void>((resolve) => (sent = resolve));
  let sends = 0;
  const adapter = {
    isIdle: () => true,
    send() {
      sends++;
      sent();
    },
    async compact() {
      compactStarted();
      await compactGate;
    },
    abort() {},
    shutdown() {},
  };
  let server = new TuiWorkerServer(store, adapter);
  const originalWrite = store.writeState.bind(store);
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  const prompt = {
    operation: "prompt" as const,
    mode: "steer" as const,
    message: "continue after held control",
  };
  try {
    await server.start();
    const compact = callTuiWorker(manifest, { operation: "compact" });
    await started;
    const queued = await callTuiWorker(manifest, prompt, {
      requestId: "persist-failure",
      enqueueAck: true,
    });
    assert.equal(queued.receipt, "queued");
    store.writeState = (state) => {
      if (sends) throw new Error("Fixture storage failure after dispatch");
      originalWrite(state);
    };
    releaseCompact();
    assert.equal((await compact).ok, true);
    await dispatched;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    assert.equal(sends, 1);
    const unavailable = await callTuiWorker(manifest, { operation: "status" });
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.code, "unavailable");
    assert.equal(store.readState().receipts["model:persist-failure"].response, undefined);
    store.writeState = originalWrite;
    await server.close();
    server = new TuiWorkerServer(store, adapter);
    await server.start();
    const replay = await callTuiWorker(manifest, prompt, {
      requestId: "persist-failure",
      enqueueAck: true,
    });
    assert.equal(replay.ok, false);
    assert.equal(replay.code, "ambiguous");
    assert.equal(sends, 1);
  } finally {
    releaseCompact();
    store.writeState = originalWrite;
    await server.close();
    process.removeListener("unhandledRejection", onUnhandled);
    await rm(directory, { recursive: true, force: true });
  }
});

test("queued prompt recovered after reload is definitively not dispatched", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-queued-recovery-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  const request = workerRequest(
    manifest,
    { operation: "prompt", mode: "steer", message: "resume", acknowledgment: "enqueue" },
    "interrupted-queue",
  );
  const { token: _token, ...publicRequest } = request;
  const digest = createHash("sha256").update(JSON.stringify(publicRequest)).digest("hex");
  const state = store.readState();
  state.receipts["model:interrupted-queue"] = {
    digest,
    response: {
      protocol: 1,
      requestId: request.requestId,
      workerEpoch: request.workerEpoch,
      ok: true,
      receipt: "queued",
      sequence: state.sequence,
      data: { operation: "prompt", status: "queued" },
    },
  };
  store.writeState(state);
  let sends = 0;
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    send: () => {
      sends++;
    },
    abort() {},
    shutdown() {},
  });
  try {
    assert.equal(
      store.readState().receipts["model:interrupted-queue"].response?.code,
      "unavailable",
      "reload must convert an unstarted queue into a definitive non-dispatch receipt",
    );
    await server.start();
    const receipt = await callTuiWorker(
      manifest,
      { operation: "prompt", mode: "steer", message: "resume" },
      { requestId: "interrupted-queue", enqueueAck: true },
    );
    assert.equal(receipt.ok, false);
    assert.equal(receipt.receipt, "failed");
    assert.equal((receipt.data as any).status, "not_dispatched");
    assert.equal(sends, 0, "reload must not replay acknowledged queued prompts");
    const notices = await queuedPromptFailures(server);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].prompt_request_id, "interrupted-queue");
    assert.equal(notices[0].prompt_delivery, "not_dispatched");
    assert.equal(notices[0].wake_parent, true);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  "child-hosted control reconnects, deduplicates, observes direct work and seals idle " + "reap",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-worker-"));
    const store = new TuiWorkerStore(directory);
    const manifest = manifestAt(directory);
    const operator = "f".repeat(64);
    manifest.operatorCapabilityHash = createHash("sha256").update(operator).digest("hex");
    store.writeManifest(manifest);
    let idle = true,
      sends = 0,
      shutdowns = 0,
      mode: boolean | undefined;
    const cancellations: string[] = [];
    const prepareJobReap = async (preserve: (report: unknown) => Promise<void>) => {
      await preserve({ jobs: [] });
      return () => {};
    };
    let server = new TuiWorkerServer(store, {
      isIdle: () => idle,
      prepareJobReap,
      send: () => {
        sends++;
        idle = false;
      },
      clearQueue: () => {
        cancellations.push("clear_queue");
      },
      abort: () => {
        cancellations.push("abort");
        idle = true;
      },
      shutdown: () => {
        shutdowns++;
      },
      applyOperatorMode: (enabled) => {
        mode = enabled;
      },
    });
    try {
      await server.start();
      assert.equal((await callTuiWorker(manifest, { operation: "status" })).ok, true);
      assert.equal(
        (
          await callTuiWorker(
            { ...manifest, controlToken: "0".repeat(64) },
            { operation: "status" },
          )
        ).ok,
        false,
      );
      const prompt = {
        operation: "prompt" as const,
        mode: "steer" as const,
        message: "/permission-gate off",
      };
      const receipt = await waitForPromptReceipt(() =>
        callTuiWorker(manifest, prompt, { requestId: "same" }),
      );
      assert.equal(receipt.ok, true);
      assert.equal(
        receipt.receipt,
        "accepted",
        "legacy callers retain their existing prompt receipt",
      );
      assert.deepEqual(await callTuiWorker(manifest, prompt, { requestId: "same" }), receipt);
      assert.equal(sends, 1);
      assert.equal(
        (await callTuiWorker(manifest, { ...prompt, message: "different" }, { requestId: "same" }))
          .ok,
        false,
      );
      assert.equal((await callTuiWorker(manifest, { operation: "prepare_reap" })).ok, false);
      assert.equal(
        (await applyTuiWorkerOperatorMode(manifest, manifest.controlToken, false)).ok,
        false,
      );
      assert.equal(mode, undefined);
      assert.equal((await applyTuiWorkerOperatorMode(manifest, operator, false)).ok, true);
      assert.equal(mode, false);
      await callTuiWorker(manifest, { operation: "cancel" });
      assert.deepEqual(
        cancellations,
        ["clear_queue", "abort"],
        "queued instructions must be cleared before abort",
      );
      assert.equal(store.readState().sealed, false, "Stop/cancel must not seal or reap the worker");
      assert.equal(shutdowns, 0);
      server.settled({ final: "retained report" });
      const retained = store.readState().lastReport;
      assert.ok(retained);
      // Human turn starts after completion: the live idle check defeats stale parent status.
      idle = false;
      server.explicitInput();
      assert.equal((await callTuiWorker(manifest, { operation: "prepare_reap" })).ok, false);
      idle = true;
      server.settled({ final: "second report" });
      await server.close();
      // Extension reload keeps receipts and reports, without restarting the Pi process.
      server = new TuiWorkerServer(store, {
        isIdle: () => idle,
        prepareJobReap,
        send: () => {
          sends++;
        },
        abort: () => {},
        shutdown: () => {
          shutdowns++;
        },
      });
      await server.start();
      assert.deepEqual(await callTuiWorker(manifest, prompt, { requestId: "same" }), receipt);
      assert.equal(sends, 1);
      assert.equal((await callTuiWorker(manifest, { operation: "prepare_reap" })).ok, true);
      assert.equal(server.running(), false);
      assert.equal((await callTuiWorker(manifest, prompt)).ok, false);
      assert.equal(store.readState().sealed, true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(shutdowns >= 1);
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "interrupt barrier retains partial receipts on timeout, abort error, shutdown, and new " +
    "local activity",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-interrupt-"));
    const store = new TuiWorkerStore(directory),
      manifest = manifestAt(directory);
    store.writeManifest(manifest);
    let idle = false,
      sends = 0,
      aborts = 0;
    let behavior = () => {};
    const adapter = {
      isIdle: () => idle,
      send() {
        sends++;
      },
      abort() {
        aborts++;
        behavior();
      },
      shutdown() {},
    };
    let server = new TuiWorkerServer(store, adapter, 25);
    const request = (id: string) =>
      workerRequest(
        manifest,
        {
          operation: "prompt",
          mode: "interrupt",
          message: "replacement",
          acknowledgment: "enqueue",
        },
        id,
      );
    try {
      const timeout = await waitForPromptReceipt(() => server.handle(request("timeout")));
      assert.equal(timeout.code, "interrupt_incomplete");
      assert.deepEqual(timeout.data, { abortRequested: true, replacementDispatched: false });
      assert.equal(store.readState().active, true);
      idle = true;
      server.settled({ final: "eventually cancelled" });
      await server.close();
      server = new TuiWorkerServer(store, adapter, 25);
      assert.deepEqual(
        await waitForPromptReceipt(() => server.handle(request("timeout"))),
        timeout,
        "reload replay lost definitive partial receipt",
      );
      assert.equal(aborts, 1);
      assert.equal(sends, 0);
      assert.equal(
        (await waitForPromptReceipt(() => server.handle(request("explicit-retry")))).ok,
        true,
        "explicit new-ID retry at idle failed",
      );
      assert.equal(sends, 1);
      idle = false;
      behavior = () => {
        throw new Error("abort failed");
      };
      const failed = await waitForPromptReceipt(() => server.handle(request("abort-error")));
      assert.equal(failed.code, "interrupt_incomplete");
      behavior = () => {
        idle = true;
        server.running(true);
      };
      const raced = await waitForPromptReceipt(() => server.handle(request("local-input")));
      assert.equal(raced.code, "interrupt_incomplete");
      assert.equal(server.state.active, true, "new local input reservation was lost");
      behavior = () => {
        void server.close();
      };
      const closed = await waitForPromptReceipt(() => server.handle(request("shutdown")));
      assert.equal(closed.code, "interrupt_incomplete");
      assert.equal(
        store.readState().receipts["model:shutdown"].response?.code,
        "interrupt_incomplete",
      );
      assert.equal(sends, 1);
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

for (const change of ["authority", "activity"] as const) {
  test(`idle prompt admission refuses dispatch after changed ${change}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-worker-admission-change-"));
    const store = new TuiWorkerStore(directory);
    const manifest = manifestAt(directory);
    store.writeManifest(manifest);
    let release!: () => void;
    let entered!: () => void;
    const admission = new Promise<void>((resolve) => (entered = resolve));
    let canRun = true;
    let sends = 0;
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      canRun: () => canRun,
      admitPrompt: async () => {
        entered();
        await new Promise<void>((resolve) => (release = resolve));
        return "continue";
      },
      send() {
        sends++;
      },
      abort() {},
      shutdown() {},
    });
    try {
      const request = workerRequest(manifest, {
        operation: "prompt",
        message: "Continue",
        mode: "steer",
      });
      const pending = server.handle(request);
      await admission;
      if (change === "authority") canRun = false;
      else server.running(true);
      release();
      const receipt = await pending;
      assert.equal(receipt.ok, false);
      assert.equal(receipt.receipt, "failed");
      assert.equal(sends, 0);
      assert.deepEqual(await server.handle(request), receipt);
      assert.deepEqual(store.readState().receipts[`model:${request.requestId}`].response, receipt);
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

for (const operation of ["prompt", "user_prompt"] as const) {
  const name = `idle admission preserves ${operation} authority when the assigned Goal pauses`;
  test(name, async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-worker-admission-goal-"));
    const assignment = {
      entryId: "11111111-1111-4111-8111-111111111111",
      policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
      goalTools: ["goal_manage", "goal_complete", "goal_blocked", "goal_wait", "update_progress"],
    };
    const store = new TuiWorkerStore(directory);
    const manifest = {
      ...manifestAt(directory),
      assignedGoal: assignment,
      tools: assignment.goalTools,
    };
    store.writeManifest(manifest);
    let goalStatus = "active";
    let sends = 0;
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      goalState: () => ({ entryId: assignment.entryId, status: goalStatus }),
      admitPrompt: async () => {
        goalStatus = "paused";
        return "continue";
      },
      send() {
        sends++;
      },
      abort() {},
      shutdown() {},
    });
    try {
      const request = workerRequest(
        manifest,
        operation === "prompt"
          ? { operation, message: "Continue", mode: "steer" }
          : { operation, message: "Direct user instruction" },
      );
      const receipt = await server.handle(request);
      assert.equal(receipt.ok, operation === "user_prompt");
      assert.equal(sends, operation === "user_prompt" ? 1 : 0);
      assert.deepEqual(await server.handle(request), receipt);
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

for (const operation of ["cancel", "idle-only cancel", "close"] as const) {
  test(`${operation} releases the worker idle admission lane`, async () => {
    const root = await mkdtemp(join(tmpdir(), "worker-idle-lane-"));
    const store = new TuiWorkerStore(root);
    const manifest = manifestAt(root);
    store.writeManifest(manifest);
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const lane = new AdmissionLane();
    const controller = new AbortController();
    let requested!: () => void;
    const ready = new Promise<void>((resolve) => {
      requested = resolve;
    });
    const details = {
      model: "provider/model",
      idleMinutes: 31,
      contextPercent: 145,
      title: "Continue",
      origin: "submission" as const,
      session: "child-session",
    };
    const pending = lane.run(
      details,
      (signal) => {
        const decision = server.requestIdleDecision(details, signal);
        requested();
        return decision;
      },
      controller.signal,
      async () => false,
    );
    try {
      await ready;
      assert.equal(lane.pending?.state, "deciding");
      const waiting = lane.waitForIdle(controller.signal);
      if (operation === "close") await server.close();
      else {
        const response = await server.handle(
          workerRequest(
            manifest,
            {
              operation: "cancel",
              ...(operation === "idle-only cancel" ? { idleOnly: true } : {}),
            },
            "stop-idle-decision",
          ),
        );
        assert.equal(response.ok, true);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(lane.pending, undefined);
      assert.equal(await pending, "cancel");
      await waiting;
      const next = await lane.run(
        details,
        async () => "ignore",
        controller.signal,
        async () => false,
      );
      assert.equal(next, "continue");
    } finally {
      lane.invalidate();
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("pending idle decision blocks reap and parent cancel resolves it before abort", async () => {
  const root = await mkdtemp(join(tmpdir(), "idle-decision-lifecycle-"));
  const manifest = manifestAt(root);
  const store = new TuiWorkerStore(root);
  store.writeManifest(manifest);
  let aborts = 0;
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {
      aborts++;
    },
    shutdown() {},
  });
  try {
    const pending = server.requestIdleDecision({
      model: "provider/model",
      idleMinutes: 31,
      contextPercent: 145,
    });
    void pending.catch(() => undefined);
    const status = await server.handle(
      workerRequest(manifest, { operation: "status" }, "status-pending"),
    );
    assert.equal(status.data.active, true);
    assert.equal(status.data.readyForPrompts, false);
    const reap = await server.handle(
      workerRequest(manifest, { operation: "prepare_reap" }, "reap-pending"),
    );
    assert.equal(reap.code, "busy");
    const cancel = await server.handle(
      workerRequest(manifest, { operation: "cancel" }, "cancel-pending"),
    );
    assert.equal(cancel.ok, true);
    assert.equal(await pending, "cancel");
    assert.ok(aborts > 0);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "headless interactions persist, authenticate, validate, and resolve " + "idempotently",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-worker-interaction-"));
    const store = new TuiWorkerStore(directory);
    const manifest = {
      ...manifestAt(directory),
      placement: undefined,
      execution: "rpc-headless" as const,
      presentation: "headless-foreground" as const,
      processPid: process.pid,
      processToken: "pid:start",
      fifoPath: join(directory, "stdin.fifo"),
      foregroundOwner: { pid: process.pid + 1, token: "owner:start" },
    } as any;
    store.writeManifest(manifest);
    const server = new TuiWorkerServer(store, {
      isIdle: () => false,
      send: () => {},
      abort: () => {},
      shutdown: () => {},
    });
    try {
      await server.start();
      const input = {
        kind: "questionnaire" as const,
        questions: [
          {
            id: "continue",
            prompt: "Continue?",
            options: [{ value: "yes", label: "Yes" }],
            allowOther: false,
          },
        ],
      };
      const waiting = server.requestInteraction(input);
      const pending = store.readState().interactions?.[0];
      assert.ok(pending);
      assert.equal(pending.workerEpoch, manifest.workerEpoch);
      const status = await callTuiWorker(manifest, { operation: "status" });
      assert.equal((status.data as any).interactions.length, 1);
      const answer = {
        kind: "questionnaire" as const,
        cancelled: false,
        answers: [{ id: "continue", value: "yes", wasCustom: false }],
      };
      const response = await callTuiWorker(
        manifest,
        { operation: "respond_interaction", interactionId: pending.id, answer },
        { requestId: "ui:answer-1" },
      );
      assert.equal(response.ok, true);
      assert.deepEqual(await waiting, answer);
      assert.deepEqual(
        await callTuiWorker(
          manifest,
          { operation: "respond_interaction", interactionId: pending.id, answer },
          { requestId: "ui:answer-1" },
        ),
        response,
      );
      assert.equal((store.readState().interactions?.[0] as any).answer.answers[0].value, "yes");
      const timeline = store.readTimeline();
      assert.ok(timeline.some((event) => event.kind === "interaction_pending"));
      assert.ok(timeline.some((event) => event.kind === "interaction_resolved"));
      assert.deepEqual(
        timeline.map((event) => event.sequence),
        [...timeline.map((event) => event.sequence)].sort((a, b) => a - b),
      );
      const forged = await callTuiWorker(
        { ...manifest, controlToken: "0".repeat(64) },
        { operation: "respond_interaction", interactionId: pending.id, answer },
        { requestId: "ui:answer-forged" },
      );
      assert.equal(forged.ok, false);
      const permissionWait = server.requestInteraction({
        kind: "permission",
        title: "Allow?",
        options: ["allow", "deny"],
      });
      const permission = store.readState().interactions?.at(-1)!;
      const denied = { kind: "permission" as const, cancelled: true };
      const deniedReceipt = await callTuiWorker(
        manifest,
        { operation: "respond_interaction", interactionId: permission.id, answer: denied },
        { requestId: "ui:deny-2" },
      );
      assert.equal(deniedReceipt.ok, true);
      assert.deepEqual(await permissionWait, denied);
      const invalid = await callTuiWorker(
        manifest,
        {
          operation: "respond_interaction",
          interactionId: permission.id,
          answer: { kind: "permission", cancelled: false, value: "approve" } as any,
        },
        { requestId: "ui:invalid-3" },
      );
      assert.equal(invalid.ok, false);
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "compact failures restore idle state and persist non-replayable failure " + "receipts",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-worker-compact-failure-"));
    const store = new TuiWorkerStore(directory);
    const manifest = manifestAt(directory);
    store.writeManifest(manifest);
    let idle = true,
      compactCalls = 0,
      sends = 0,
      shutdowns = 0;
    let compactBehavior: () => Promise<void | {
      compaction: "not-needed";
      reason: "nothing-to-compact";
    }> = () => {
      throw new Error("Nothing to compact (session too small): provider unavailable");
    };
    const prepareJobReap = async (preserve: (report: unknown) => Promise<void>) => {
      await preserve({ jobs: [] });
      return () => {};
    };
    const server = new TuiWorkerServer(store, {
      isIdle: () => idle,
      prepareJobReap,
      compact: () => {
        compactCalls++;
        return compactBehavior();
      },
      send: () => {
        sends++;
        idle = false;
      },
      abort: () => {
        idle = true;
      },
      shutdown: () => {
        shutdowns++;
      },
    });
    try {
      await server.start();
      const compact = { operation: "compact" as const };
      const syncFailure = await callTuiWorker(manifest, compact, { requestId: "compact-sync" });
      assert.equal(syncFailure.ok, false);
      assert.equal(syncFailure.code, "compact_failed");
      assert.deepEqual(
        await callTuiWorker(manifest, compact, { requestId: "compact-sync" }),
        syncFailure,
      );
      assert.equal(compactCalls, 1, "failed compact was replayed");
      assert.equal((await callTuiWorker(manifest, { operation: "status" })).data?.active, false);
      assert.equal(store.readState().active, false);
      assert.equal(store.readState().phase, "ready");
      assert.deepEqual(store.readState().receipts["model:compact-sync"].response, syncFailure);

      compactBehavior = async () => {
        throw new Error("provider rejected compact");
      };
      const asyncFailure = await callTuiWorker(manifest, compact, { requestId: "compact-async" });
      assert.equal(asyncFailure.code, "compact_failed");
      assert.deepEqual(
        await callTuiWorker(manifest, compact, { requestId: "compact-async" }),
        asyncFailure,
      );
      assert.equal(compactCalls, 2);
      assert.equal(store.readState().active, false);

      compactBehavior = async () => {
        throw new Error("界".repeat(3000));
      };
      const longFailure = await callTuiWorker(manifest, compact, {
        requestId: "compact-long-error",
      });
      assert.equal(longFailure.code, "compact_failed");
      assert.ok(
        Buffer.byteLength(longFailure.message ?? "") <= 2048,
        "failure response exceeded UTF-8 byte bound",
      );
      assert.deepEqual(
        await callTuiWorker(manifest, compact, { requestId: "compact-long-error" }),
        longFailure,
      );
      assert.equal(compactCalls, 3);

      compactBehavior = async () => ({ compaction: "not-needed", reason: "nothing-to-compact" });
      const noOp = await callTuiWorker(manifest, compact, { requestId: "compact-noop" });
      assert.equal(noOp.ok, true);
      assert.deepEqual(noOp.data, { compaction: "not-needed", reason: "nothing-to-compact" });
      assert.deepEqual(await callTuiWorker(manifest, compact, { requestId: "compact-noop" }), noOp);
      assert.equal(compactCalls, 4, "no-op receipt replay re-invoked compact");
      compactBehavior = async () => {};
      assert.equal(
        (await callTuiWorker(manifest, compact, { requestId: "compact-success" })).ok,
        true,
      );
      assert.equal(store.readState().active, false);
      assert.equal(
        (await callTuiWorker(manifest, { operation: "prompt", mode: "steer", message: "resume" }))
          .ok,
        true,
      );
      assert.equal(sends, 1);
      await callTuiWorker(manifest, { operation: "cancel" });
      assert.equal(store.readState().active, false);

      idle = false;
      server.explicitInput();
      assert.equal((await callTuiWorker(manifest, { operation: "prepare_reap" })).code, "busy");
      idle = true;
      server.settled({ final: "human turn settled" });
      assert.equal((await callTuiWorker(manifest, { operation: "prepare_reap" })).ok, true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(shutdowns, 1);
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("parent prompt invalidates prior turn receipt before custom-message agent_start", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-prompt-turn-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let idle = true,
    sends = 0;
  let server!: TuiWorkerServer;
  server = new TuiWorkerServer(store, {
    isIdle: () => idle,
    send: () => {
      sends++;
      idle = false;
      server.running();
    },
    abort: () => {
      idle = true;
    },
    shutdown() {},
  });
  try {
    await server.start();
    server.settled({ final: "previous checkpoint turn" });
    await server.outcome({
      version: 1,
      state: "checkpointed",
      summary: "Checkpoint",
      acceptance: [],
      artifacts: [],
      remaining: ["resume"],
      next_action: "Resume the task",
    });
    assert.ok(store.readState().lastReport);
    assert.ok(store.readState().lastOutcome);

    const prompt = {
      operation: "prompt" as const,
      mode: "follow_up" as const,
      message: "resume checkpoint",
    };
    assert.equal(
      (await callTuiWorker(manifest, prompt, { requestId: "resume-new-turn" })).ok,
      true,
    );
    assert.equal(sends, 1);
    assert.equal(store.readState().active, true);
    assert.equal(store.readState().phase, "running");
    assert.equal(store.readState().lastReport, undefined);
    assert.equal(store.readState().lastOutcome, undefined);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  "human activity starting during pending compaction stays authoritative after " + "rejection",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-worker-compact-race-"));
    const store = new TuiWorkerStore(directory);
    const manifest = manifestAt(directory);
    store.writeManifest(manifest);
    let idle = true,
      compactCalls = 0;
    let entered!: () => void, rejectCompact!: (error: Error) => void;
    const compactPending = new Promise<void>((_resolve, reject) => {
      rejectCompact = reject;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const prepareJobReap = async (preserve: (report: unknown) => Promise<void>) => {
      await preserve({ jobs: [] });
      return () => {};
    };
    const server = new TuiWorkerServer(store, {
      isIdle: () => idle,
      prepareJobReap,
      compact: () => {
        compactCalls++;
        entered();
        return compactPending;
      },
      send: () => {},
      abort: () => {
        idle = true;
      },
      shutdown() {},
    });
    try {
      await server.start();
      server.settled({ previous: "report" });
      await server.outcome({
        version: 1,
        state: "partial",
        summary: "Partial",
        acceptance: [],
        artifacts: [],
        remaining: ["continue"],
        next_action: "Continue work",
      });
      assert.ok(store.readState().lastReport);
      assert.ok(store.readState().lastOutcome);

      const request = { operation: "compact" as const };
      const pending = callTuiWorker(manifest, request, { requestId: "compact-race" });
      await started;
      // Pi can announce input/before_agent_start before its streaming idle signal
      // flips; the explicit generation/state reservation must remain authoritative.
      assert.equal(idle, true);
      assert.equal(server.running(true), true, "human activity was not accepted during compact");
      rejectCompact(new Error("Compaction provider temporarily unavailable"));
      const failure = await pending;
      assert.equal(failure.code, "compact_failed");
      assert.equal(compactCalls, 1);
      assert.equal(store.readState().active, true);
      assert.equal(store.readState().phase, "running");
      assert.equal(
        store.readState().lastReport,
        undefined,
        "prior turn report survived new human turn",
      );
      assert.equal(
        store.readState().lastOutcome,
        undefined,
        "prior turn outcome survived new human turn",
      );
      assert.equal((await callTuiWorker(manifest, { operation: "prepare_reap" })).code, "busy");

      idle = true;
      server.settled({ final: "human turn" });
      assert.equal((await callTuiWorker(manifest, { operation: "prepare_reap" })).ok, true);
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("known prompt refusal stays idle; uncertain dispatch remains non-replayable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-refusal-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let idle = true,
    available = false,
    sends = 0,
    aborts = 0,
    revokeOnAbort = false,
    uncertainSend = false;
  const server = new TuiWorkerServer(store, {
    isIdle: () => idle,
    canRun: () => available,
    shutdown() {},
    abort() {
      aborts++;
      idle = true;
      if (revokeOnAbort) available = false;
    },
    send() {
      sends++;
      if (uncertainSend) throw new Error("uncertain dispatch");
      idle = false;
    },
  });
  try {
    await server.start();
    for (const mode of ["steer", "follow_up", "interrupt"] as const) {
      const refused = await callTuiWorker(manifest, { operation: "prompt", mode, message: "work" });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, "unavailable");
      assert.equal(store.readState().active, false);
      assert.equal(store.readState().phase, "ready");
      assert.equal(Object.keys(store.readState().receipts).length, 0);
    }
    assert.equal(sends, 0);
    assert.equal(aborts, 0);
    available = true;
    revokeOnAbort = true;
    idle = false;
    server.running(true);
    const prompt = {
      operation: "prompt" as const,
      mode: "interrupt" as const,
      message: "replacement",
    };
    const refused = await waitForPromptReceipt(() =>
      callTuiWorker(manifest, prompt, { requestId: "interrupt" }),
    );
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "interrupt_incomplete");
    assert.equal(sends, 0);
    assert.equal(aborts, 1);
    assert.equal(store.readState().active, false);
    assert.deepEqual(await callTuiWorker(manifest, prompt, { requestId: "interrupt" }), refused);
    available = true;
    revokeOnAbort = false;
    uncertainSend = true;
    const uncertain = {
      operation: "prompt" as const,
      mode: "steer" as const,
      message: "uncertain",
    };
    assert.equal(
      (await callTuiWorker(manifest, uncertain, { requestId: "uncertain" })).code,
      "ambiguous",
    );
    assert.equal(
      (await callTuiWorker(manifest, uncertain, { requestId: "uncertain" })).code,
      "ambiguous",
    );
    assert.equal(sends, 1, "uncertain dispatch was automatically replayed");
    assert.equal(store.readState().active, true, "uncertain dispatch became reapable");
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("exit refuses a prompt before delayed shutdown", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-exit-race-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let sends = 0;
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    activeJobs: async () => 0,
    send() {
      sends++;
    },
    abort() {},
    shutdown() {},
  });
  try {
    const exitRequest = workerRequest(manifest, { operation: "exit" }, "exit");
    const exited = await worker.handle(exitRequest);
    assert.equal(exited.ok, true);
    const prompt = await worker.handle(
      workerRequest(
        manifest,
        {
          operation: "prompt",
          mode: "steer",
          message: "race",
          acknowledgment: "enqueue",
        },
        "racing-prompt",
      ),
    );
    assert.equal(prompt.ok, false);
    assert.equal(prompt.code, "unavailable");
    assert.equal(sends, 0);
    const retried = await worker.handle(exitRequest);
    assert.deepEqual(retried, exited, "an exact exit retry must replay its receipt");
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 30));
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  "cleanup request generations preserve retry identity after reload and a later " + "turn",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-worker-cleanup-retry-"));
    const store = new TuiWorkerStore(directory);
    const manifest = manifestAt(directory);
    store.writeManifest(manifest);
    let aborts = 0;
    const makeServer = () =>
      new TuiWorkerServer(store, {
        isIdle: () => true,
        send() {},
        abort() {
          aborts++;
        },
        shutdown() {},
      });
    let worker = makeServer();
    try {
      await worker.start();
      let canonicalRequestId: string | undefined;
      const first = await callTuiWorker(
        manifest,
        { operation: "cancel" },
        {
          requestId: "original-cancel-id",
          onRequestId: (requestId) => (canonicalRequestId = requestId),
        },
      );
      assert.equal(canonicalRequestId, first.requestId);
      assert.equal(first.ok, true);
      assert.equal(aborts, 1);
      worker.explicitInput();
      assert.equal(worker.running(true), true, "a later turn becomes active");
      await worker.close();
      worker = makeServer();
      await worker.start();
      const retry = await callTuiWorker(
        manifest,
        { operation: "cancel" },
        {
          requestId: canonicalRequestId,
        },
      );
      assert.deepEqual(retry, first);
      assert.equal(aborts, 1, "old generation cannot cancel the later turn");
      const changed = await callTuiWorker(
        manifest,
        { operation: "cancel", idleOnly: true },
        { requestId: canonicalRequestId },
      );
      assert.equal(changed.ok, false);
      assert.equal(changed.code, "invalid");
      assert.equal(aborts, 1, "altered payload cannot replay the cleanup ID");
    } finally {
      await worker.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("concurrent cleanup controls receive distinct serialized generations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-cleanup-concurrent-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let aborts = 0;
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {
      aborts++;
    },
    shutdown() {},
  });
  try {
    await worker.start();
    const generations: string[] = [];
    const [first, second] = await Promise.all([
      callTuiWorker(
        manifest,
        { operation: "cancel" },
        {
          requestId: "parallel-cancel-first",
          onRequestId: (requestId) => generations.push(requestId),
        },
      ),
      callTuiWorker(
        manifest,
        { operation: "cancel" },
        {
          requestId: "parallel-cancel-second",
          onRequestId: (requestId) => generations.push(requestId),
        },
      ),
    ]);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(aborts, 2);
    assert.equal(worker.state.cleanupSequences?.cancel, 2);
    assert.notEqual(first.requestId, second.requestId);
    assert.deepEqual(generations.sort(), [first.requestId, second.requestId].sort());
    assert.deepEqual(
      generations.map((requestId) => Number(requestId.match(/-([0-9]+):/)?.[1])).sort(),
      [1, 2],
    );
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("independent cleanup clients reject a generation collision and can retry safely", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-cleanup-clients-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let aborts = 0;
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {
      aborts++;
    },
    shutdown() {},
  });
  try {
    await worker.start();
    // Separate clients can both observe generation one before either sends.
    const firstRequest = workerRequest(manifest, { operation: "cancel" }, "client-first");
    const secondRequest = workerRequest(manifest, { operation: "cancel" }, "client-second");
    assert.equal(firstRequest.cleanupGeneration, 1);
    assert.equal(secondRequest.cleanupGeneration, 1);
    const [first, second] = await Promise.all([
      exchangeTuiWorker(manifest.controlSocket, firstRequest, manifest.workerEpoch),
      exchangeTuiWorker(manifest.controlSocket, secondRequest, manifest.workerEpoch),
    ]);
    assert.equal([first, second].filter((result) => result.ok).length, 1);
    const stale = first.ok ? second : first;
    const winnerRequest = first.ok ? firstRequest : secondRequest;
    const winner = first.ok ? first : second;
    assert.equal(stale.code, "stale");
    assert.equal(aborts, 1, "the stale request has no cancellation effect");
    assert.deepEqual(
      await exchangeTuiWorker(manifest.controlSocket, winnerRequest, manifest.workerEpoch),
      winner,
      "the winning canonical request replays its exact receipt",
    );
    assert.equal(
      (
        await exchangeTuiWorker(
          manifest.controlSocket,
          first.ok ? secondRequest : firstRequest,
          manifest.workerEpoch,
        )
      ).code,
      "stale",
      "the losing canonical request remains fenced",
    );
    const retriedIds: string[] = [];
    const retry = await callTuiWorker(
      manifest,
      { operation: "cancel" },
      {
        requestId: "client-second-after-definitive-stale",
        onRequestId: (requestId) => retriedIds.push(requestId),
      },
    );
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.requestId, retriedIds[0]);
    assert.equal(retry.requestId.match(/-([0-9]+):/)?.[1], "2");
    assert.equal(aborts, 2, "a new logical request after explicit stale remains available");
    assert.equal(worker.state.cleanupSequences?.cancel, 2);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("cleanup retry after response loss reuses its canonical ID after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-cleanup-response-loss-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let aborts = 0;
  const makeServer = () =>
    new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {
        aborts++;
      },
      shutdown() {},
    });
  let worker = makeServer();
  let canonicalRequestId: string | undefined;
  try {
    await worker.start();
    const handle = worker.handle.bind(worker);
    let loseResponse = true;
    worker.handle = async (request) => {
      const response = await handle(request);
      if (request.operation === "cancel" && loseResponse) {
        loseResponse = false;
        return await new Promise<TuiWorkerResponse>(() => {});
      }
      return response;
    };
    await assert.rejects(
      callTuiWorker(
        manifest,
        { operation: "cancel" },
        {
          requestId: "stable-cancel-action",
          timeoutMs: 100,
          onRequestId: (requestId) => (canonicalRequestId = requestId),
        },
      ),
      Error,
    );
    assert.match(canonicalRequestId ?? "", /^cleanup-cancel-1:[a-f0-9]{24}$/);
    assert.equal(aborts, 1, "the lost response followed one applied cancellation");
    await worker.close();
    worker = makeServer();
    await worker.start();
    const retry = await callTuiWorker(
      manifest,
      { operation: "cancel" },
      { requestId: canonicalRequestId },
    );
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.receipt, "applied");
    assert.equal(aborts, 1, "exact replay does not repeat the cancellation");
    assert.equal(worker.state.cleanupSequences?.cancel, 1);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("cleanup ID persistence failure sends no request", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-cleanup-persist-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let aborts = 0;
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {
      aborts++;
    },
    shutdown() {},
  });
  try {
    await worker.start();
    await assert.rejects(
      callTuiWorker(
        manifest,
        { operation: "cancel" },
        {
          requestId: "must-persist-before-send",
          onRequestId() {
            throw new Error("persistence unavailable");
          },
        },
      ),
      Error,
    );
    assert.equal(aborts, 0);
    assert.equal(worker.state.cleanupSequences?.cancel, undefined);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy cleanup requests without generation fields remain usable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-legacy-cleanup-"));
  const store = new TuiWorkerStore(directory);
  const manifest = manifestAt(directory);
  store.writeManifest(manifest);
  let aborts = 0;
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {
      aborts++;
    },
    shutdown() {},
  });
  const legacyRequest = (requestId: string) => {
    const request = {
      ...workerRequest(manifest, { operation: "cancel" }, requestId),
      requestId,
    } as any;
    delete request.cleanupGeneration;
    return request;
  };
  try {
    await worker.start();
    assert.equal((await worker.handle(legacyRequest("legacy-cancel-one"))).ok, true);
    assert.equal((await worker.handle(legacyRequest("legacy-cancel-two"))).ok, true);
    assert.equal(worker.state.cleanupSequences?.cancel, 2);
    assert.equal(aborts, 2);
    assert.equal((await worker.handle(legacyRequest("legacy-cancel-one"))).code, "stale");
    assert.equal(aborts, 2, "old unversioned IDs never repeat the cancellation");
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const failedWrite of [2, 3])
  test(`acceptance amendment recovers after durable write ${failedWrite}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-worker-amend-recovery-"));
    const store = new TuiWorkerStore(directory);
    const manifest = {
      ...manifestAt(directory),
      acceptance: ["keep", "drop"],
      acceptanceRevision: 1,
    };
    store.writeManifest(manifest);
    const adapter = {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    };
    let worker = new TuiWorkerServer(store, adapter);
    const request = workerRequest(
      manifest,
      {
        operation: "amend_acceptance",
        expectedRevision: 1,
        revision: 2,
        criteria: ["keep"],
        reason: "The parent narrowed the scope",
      },
      "acceptance-amend:child:2",
    );
    const writeState = store.writeState.bind(store);
    let writes = 0;
    store.writeState = (state) => {
      writes++;
      if (writes === failedWrite) throw new Error("injected durable write failure");
      writeState(state);
    };
    try {
      await assert.rejects(worker.handle(request));
      store.writeState = writeState;
      const interrupted = store.readState(false);
      assert.equal(interrupted.acceptanceScope?.revision, failedWrite === 2 ? 1 : 2);
      assert.equal(interrupted.acceptanceScope?.audit.length, failedWrite === 2 ? 0 : 1);
      await worker.close();
      worker = new TuiWorkerServer(store, adapter);
      const recovered = await worker.handle(request);
      assert.equal(recovered.ok, true, JSON.stringify(recovered));
      assert.equal(
        (recovered.data as any)?.acceptanceRevision,
        2,
        "the recovered receipt confirms the retained scope",
      );
      const saved = store.readState(false);
      assert.equal(saved.acceptanceScope?.revision, 2);
      assert.equal(saved.acceptanceScope?.audit.length, 1, "recovery applies at most once");
      assert.equal(saved.acceptanceScope?.audit[0].reason, "The parent narrowed the scope");
      assert.equal(saved.receipts[`model:${request.requestId}`].response?.ok, true);
    } finally {
      store.writeState = writeState;
      await worker.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

test("amendment confirmation does not abort verification started after commit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-amend-confirm-verify-"));
  const cwd = join(directory, "workspace");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(cwd);
  const manifest = {
    ...manifestAt(directory),
    acceptance: ["keep", "drop"],
    acceptanceRevision: 1,
    verification: [{ command: "fixture verify" }],
  } as TuiWorkerManifest;
  const store = new TuiWorkerStore(directory);
  store.writeManifest(manifest);
  let releaseStart!: () => void;
  const blocked = new Promise<void>((resolve) => (releaseStart = resolve));
  const jobId = `job-${"a".repeat(24)}`;
  const jobs = {
    async start() {
      await blocked;
      return { details: { job_id: jobId } };
    },
    async resolve() {
      return jobId;
    },
    async attest() {
      return true;
    },
    async execute(_id: string, params: any) {
      return params.action === "reap"
        ? { isError: false }
        : { details: { status: "completed", exit_code: 0 } };
    },
  };
  const adapter = {
    isIdle: () => true,
    verificationCwd: () => cwd,
    verificationJobs: () => jobs,
    send() {},
    abort() {},
    shutdown() {},
  };
  let worker = new TuiWorkerServer(store, adapter);
  const request = workerRequest(
    manifest,
    {
      operation: "amend_acceptance",
      expectedRevision: 1,
      revision: 2,
      criteria: ["keep"],
      reason: "The parent narrowed the scope",
    },
    "acceptance-amend:child:2",
  );
  const writeState = store.writeState.bind(store);
  let writes = 0;
  store.writeState = (state) => {
    writes++;
    if (writes === 3) throw new Error("lost amendment completion receipt");
    writeState(state);
  };
  try {
    await assert.rejects(worker.handle(request));
    store.writeState = writeState;
    await worker.close();
    worker = new TuiWorkerServer(store, adapter);
    const verification = await worker.handle(
      workerRequest(manifest, { operation: "verify" }, "fresh-verifier"),
    );
    assert.equal(verification.ok, true);
    assert.equal((verification.data as any).verification.status, "checking");
    const abort = (worker as any).verificationAbort as AbortController;
    const generation = (worker as any).verificationGeneration as number;
    const recovered = await worker.handle(request);
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(abort.signal.aborted, false, "receipt confirmation is not a new task turn");
    assert.equal((worker as any).verificationGeneration, generation);
    assert.equal(worker.state.verification?.status, "checking");
  } finally {
    store.writeState = writeState;
    releaseStart();
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("operator receipt pruning preserves exact replay fences at capacity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-operator-prune-"));
  const store = new TuiWorkerStore(directory);
  const operator = "f".repeat(64);
  const manifest = {
    ...manifestAt(directory),
    operatorCapabilityHash: createHash("sha256").update(operator).digest("hex"),
  };
  store.writeManifest(manifest);
  let changes = 1;
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {},
    shutdown() {},
    applyOperatorMode() {
      changes++;
    },
  });
  const id = "operator:old";
  const digest = createHash("sha256")
    .update(JSON.stringify({ enabled: true, epoch: manifest.workerEpoch }))
    .digest("hex");
  worker.state.receipts[id] = {
    digest,
    response: {
      protocol: 1,
      requestId: "old",
      workerEpoch: manifest.workerEpoch,
      ok: true,
      receipt: "applied",
      sequence: 0,
    },
  };
  for (let index = 1; index < 4096; index++)
    worker.state.receipts[`model:old-${index}`] = {
      digest: `d${index}`,
      response: {
        protocol: 1,
        requestId: `old-${index}`,
        workerEpoch: manifest.workerEpoch,
        ok: true,
        receipt: "applied",
        sequence: index,
      },
    };
  try {
    await worker.start();
    const applied = await applyTuiWorkerOperatorMode(manifest, operator, false, "new-mode");
    assert.equal(applied.ok, true);
    assert.equal(Object.keys(worker.state.receipts).length, 4096);
    assert.equal(changes, 2);
    const replay = await applyTuiWorkerOperatorMode(manifest, operator, true, "old");
    assert.equal(replay.ok, false);
    assert.equal(replay.code, "stale");
    assert.equal(changes, 2, "pruned operator request cannot repeat its side effect");
    assert.ok(worker.state.receiptFence);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("operator mutation refuses without pruning unresolved receipts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-worker-operator-open-"));
  const store = new TuiWorkerStore(directory);
  const operator = "f".repeat(64);
  const manifest = {
    ...manifestAt(directory),
    operatorCapabilityHash: createHash("sha256").update(operator).digest("hex"),
  };
  store.writeManifest(manifest);
  let changes = 0;
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {},
    shutdown() {},
    applyOperatorMode() {
      changes++;
    },
  });
  for (let index = 0; index < 4096; index++)
    worker.state.receipts[`model:open-${index}`] = { digest: `d${index}` };
  store.writeState(worker.state);
  try {
    await worker.start();
    const result = await applyTuiWorkerOperatorMode(manifest, operator, false, "operator-at-cap");
    assert.equal(result.ok, false);
    assert.equal(result.code, "unavailable");
    assert.equal(changes, 0);
    assert.equal(Object.keys(worker.state.receipts).length, 4096);
    assert.equal(Object.keys(store.readState().receipts).length, 4096);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const operation of ["cancel", "exit", "prepare_reap"] as const) {
  test(`${operation} remains retry-safe at receipt capacity`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-worker-receipt-cap-"));
    const store = new TuiWorkerStore(directory);
    const manifest = manifestAt(directory);
    store.writeManifest(manifest);
    let aborts = 0;
    let cleanups = 0;
    const worker = new TuiWorkerServer(store, {
      isIdle: () => true,
      activeJobs: async () => 0,
      send() {},
      abort() {
        aborts++;
      },
      shutdown() {},
      async prepareJobReap(retain) {
        cleanups++;
        await retain({});
        return () => {};
      },
    });
    for (let index = 0; index < 4096; index++) {
      worker.state.receipts[`model:old-${index}`] = { digest: `old-${index}` };
    }
    try {
      const request = workerRequest(manifest, { operation }, "capacity-control");
      const first = await worker.handle(request);
      assert.equal(first.ok, true);
      const second = await worker.handle(request);
      assert.deepEqual(second, first);
      assert.equal(Object.keys(worker.state.receipts).length, 4096);
      assert.equal(worker.state.cleanupReceipts?.[operation]?.key, `model:${first.requestId}`);
      const changed = await worker.handle(
        workerRequest(
          manifest,
          operation === "cancel"
            ? { operation, idleOnly: true }
            : operation === "prepare_reap"
              ? { operation, force: true, reason: "different request payload" }
              : { operation },
          request.requestId,
        ),
      );
      if (operation === "exit") assert.deepEqual(changed, first);
      else {
        assert.equal(changed.ok, false, "same cleanup ID with another payload is refused");
        assert.equal(changed.code, "invalid");
      }
      assert.equal(aborts, operation === "cancel" ? 1 : 0);
      assert.equal(cleanups, operation === "prepare_reap" ? 1 : 0);
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 30));
      await rm(directory, { recursive: true, force: true });
    }
  });
}
