import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { TUI_WORKER_MANIFEST_ENV } from "../shared/tui-worker-protocol.ts";

/**
 * Driven mode for the NixOS end-to-end tests (nix/e2e). It is active only when
 * PI_E2E_CHANNEL_ROOT is set and the conversation names a channel with
 * `E2E_DRIVE:<name>`. Each model call writes `req-<n>.json` with the messages
 * added since the last assistant message and waits for the test driver to write
 * `res-<n>.json`. The reply says what the model emits: text, tool calls, a
 * provider error, a delay, or a stream that never finishes until aborted.
 */
const E2E_CHANNEL_ROOT = "PI_E2E_CHANNEL_ROOT";
const E2E_MARKER = /E2E_DRIVE:([A-Za-z0-9_.-]+)/;
const E2E_MAX_WAIT_MS = 15 * 60_000;

function messageText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: any) => (part?.type === "text" ? part.text : "")).join("\n");
}

function e2eChannel(messages: any[]): string | undefined {
  if (!process.env[E2E_CHANNEL_ROOT]) return undefined;
  for (const message of messages) {
    if (message?.role !== "user") continue;
    const match = E2E_MARKER.exec(messageText(message));
    if (match) return match[1];
  }
  return undefined;
}

function plainJson(value: unknown): unknown {
  try {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  } catch {
    return { unserializable: true };
  }
}

function atomicJson(path: string, value: unknown) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value));
  renameSync(temporary, path);
}

function e2eRequest(channel: string, model: any, context: any) {
  const directory = join(process.env[E2E_CHANNEL_ROOT]!, channel);
  mkdirSync(directory, { recursive: true });
  const counter = join(directory, "counter");
  const n = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) || 0 : 0) + 1;
  writeFileSync(counter, String(n));
  const messages: any[] = context.messages ?? [];
  let start = messages.length;
  while (start > 0 && messages[start - 1]?.role !== "assistant") start--;
  atomicJson(join(directory, `req-${n}.json`), {
    n,
    pid: process.pid,
    model: model?.id,
    at: Date.now(),
    messageCount: messages.length,
    tools: (context.tools ?? []).map((tool: any) => tool?.name).filter(Boolean),
    subagentId: process.env.PI_SUBAGENT_ID ?? null,
    manifest: process.env[TUI_WORKER_MANIFEST_ENV] ?? null,
    messages: messages.slice(start).map((message: any) => ({
      role: message.role,
      text: messageText(message),
      toolName: message.toolName,
      toolCallId: message.toolCallId,
      isError: message.isError,
      details: plainJson(message.details),
      customType: message.customType,
    })),
  });
  return { directory, n };
}

async function e2eReply(directory: string, n: number, signal?: AbortSignal): Promise<any> {
  const path = join(directory, `res-${n}.json`);
  const deadline = Date.now() + E2E_MAX_WAIT_MS;
  while (!signal?.aborted && Date.now() < deadline) {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  if (signal?.aborted) return { aborted: true };
  return { text: "E2E driver did not answer in time." };
}

function e2eStream(model: any, context: any, options: any, channel: string) {
  const usage = {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const base = {
    role: "assistant",
    api: "openai-completions",
    provider: model?.provider ?? "harness-test",
    model: model?.id,
    usage,
  };
  let final: any;
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      const abort = () => done();
      function done() {
        clearTimeout(timer);
        options?.signal?.removeEventListener("abort", abort);
        resolve();
      }
      options?.signal?.addEventListener("abort", abort, { once: true });
      if (options?.signal?.aborted) done();
    });
  return {
    async *[Symbol.asyncIterator]() {
      const { directory, n } = e2eRequest(channel, model, context);
      yield { type: "start", partial: { ...base, content: [], timestamp: Date.now() } };
      const reply = await e2eReply(directory, n, options?.signal);
      if (reply.hang) await sleep(E2E_MAX_WAIT_MS);
      else if (Number(reply.delayMs) > 0) await sleep(Number(reply.delayMs));
      const content = (
        reply.content ?? [{ type: "text", text: String(reply.text ?? "E2E turn ended.") }]
      ).map((part: any, index: number) =>
        part.type === "toolCall" ? { id: `e2e-${channel}-${n}-${index}`, ...part } : part,
      );
      const message = {
        ...base,
        // A reply may report more context use, for scenarios that need a fuller context.
        ...(reply.usage ? { usage: { ...usage, ...reply.usage } } : {}),
        content,
        stopReason: content.some((part: any) => part.type === "toolCall") ? "toolUse" : "stop",
        timestamp: Date.now(),
      };
      if (options?.signal?.aborted || reply.aborted) {
        final = { ...message, content: [], stopReason: "aborted" };
        yield { type: "error", reason: "aborted", error: final };
      } else if (reply.error) {
        final = { ...message, content: [], stopReason: "error", errorMessage: reply.error };
        yield { type: "error", reason: "error", error: final };
      } else {
        final = message;
        yield { type: "done", reason: message.stopReason, message };
      }
    },
    result: async () => final,
  } as any;
}

/** Explicit integration-test fixture only. Never auto-discovered or deployed. */
if (
  process.env[TUI_WORKER_MANIFEST_ENV] &&
  Number(process.env.PI_TUI_TEST_HEADLESS_START_DELAY_MS) > 0
) {
  const delay = Math.min(Number(process.env.PI_TUI_TEST_HEADLESS_START_DELAY_MS), 5000);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
}
export default function deterministicWorkerProvider(pi: ExtensionAPI): void {
  if (process.env[E2E_CHANNEL_ROOT]) {
    // The packaged Pi prefixes its own tools. Restore the test shims ahead of them so faults
    // affect both bare executable lookups and managers that cache absolute paths.
    const shims = join(process.env[E2E_CHANNEL_ROOT]!, "..", "shims");
    process.env.PATH = [
      shims,
      ...(process.env.PATH ?? "").split(":").filter((entry) => entry && entry !== shims),
    ].join(":");
    // Tells the end-to-end driver which Pi process is ready for input.
    pi.on("session_start", async (_event, ctx: any) => {
      try {
        const directory = join(process.env[E2E_CHANNEL_ROOT]!, "ready");
        mkdirSync(directory, { recursive: true });
        atomicJson(join(directory, `${process.pid}.json`), {
          pid: process.pid,
          at: Date.now(),
          sessionId: ctx.sessionManager?.getSessionId?.(),
          sessionFile: ctx.sessionManager?.getSessionFile?.(),
          subagentId: process.env.PI_SUBAGENT_ID ?? null,
          hasUI: Boolean(ctx.hasUI),
          commandPath: process.env.PATH,
        });
      } catch {
        // The driver times out and reports the missing readiness.
      }
    });
  }
  const config = {
    baseUrl: "http://127.0.0.1:1/never-contacted",
    apiKey: "test-only",
    api: "openai-completions",
    models: [
      {
        id: "mock",
        name: "Deterministic worker fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32768,
        maxTokens: 1024,
      },
      {
        id: "gpt-6.1-sol",
        name: "Deterministic coordinator fixture",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32768,
        maxTokens: 1024,
      },
    ],
    streamSimple: (_model: unknown, context: any, options: any) => {
      const channel = e2eChannel(context.messages ?? []);
      if (channel) return e2eStream(_model, context, options, channel);
      const source = JSON.stringify(context.messages);
      const results = context.messages.filter((m: any) => m.role === "toolResult");
      let deployedWorkerManifest: string | undefined;
      let content: any[] = [
        {
          type: "text",
          text: source.includes("ASSERT_READ_ONLY")
            ? `TOOLS:${getCurrentTools(context.messages)
                .map((t: any) => t.name)
                .sort()
                .join(",")}`
            : "Deterministic completed task.",
        },
      ];
      const pauseBeforeOutcome =
        source.includes("PAUSE_BEFORE_TASK_OUTCOME") &&
        !results.some((r: any) => r.toolName === "task_outcome");
      if (pauseBeforeOutcome)
        content = [
          {
            type: "toolCall",
            id: "fixture-paused-outcome",
            name: "task_outcome",
            arguments: {
              version: 1,
              state: "delivered",
              summary: "Must not execute before stream completion",
              acceptance: [],
              artifacts: [],
              remaining: [],
            },
          },
        ];
      if (
        source.includes("ASK_QUESTIONNAIRE") &&
        !results.some((r: any) => r.toolName === "questionnaire")
      )
        content = [
          {
            type: "toolCall",
            id: "fixture-questionnaire",
            name: "questionnaire",
            arguments: {
              questions: [
                {
                  id: "continue",
                  prompt: "Continue?",
                  options: [
                    { value: "yes", label: "Yes" },
                    { value: "no", label: "No" },
                  ],
                  allowOther: false,
                },
              ],
            },
          },
        ];
      else if (
        source.includes("ASK_GUARDED_PERMISSION") &&
        !results.some((r: any) => r.toolName === "bash")
      ) {
        const target = process.env.PI_TUI_ROOT_PERMISSION_FILE;
        if (!target) throw new Error("Guarded permission fixture path is missing");
        const quoted = `'${target.replaceAll("'", "'\\''")}'`;
        content = [
          {
            type: "toolCall",
            id: "fixture-guarded-bash",
            name: "bash",
            arguments: { command: `chmod 777 ${quoted} && printf guarded-panel-approval` },
          },
        ];
      } else if (
        source.includes("CHECKPOINT_SMALL") &&
        !results.some((r: any) => r.toolName === "task_outcome")
      )
        content = [
          {
            type: "toolCall",
            id: "fixture-checkpoint",
            name: "task_outcome",
            arguments: {
              version: 1,
              state: "checkpointed",
              summary: "Small checkpoint fixture",
              acceptance: [],
              artifacts: [],
              remaining: ["Explicit resume"],
              next_action: "Continue with retained context",
            },
          },
        ];
      else if (
        source.includes("RUN_LOCAL_JOB") &&
        !results.some((r: any) => r.toolName === "background_job")
      )
        content = [
          {
            type: "toolCall",
            id: "fixture-local-job",
            name: "background_job",
            arguments: {
              action: "start",
              command: "printf child-job-marker; sleep 30",
              name: "Child-local fixture",
            },
          },
        ];
      else if (
        source.includes("RUN GUARDED CHECK") &&
        !results.some((r: any) => r.toolName === "bash")
      )
        content = [
          {
            type: "toolCall",
            id: "fixture-bash",
            name: "bash",
            arguments: { command: "printf guard-ok" },
          },
        ];
      else if (
        source.includes("REPORT_OUTCOME") &&
        !results.some((r: any) => r.toolName === "task_outcome")
      )
        content = [
          {
            type: "toolCall",
            id: "fixture-outcome",
            name: "task_outcome",
            arguments: {
              version: 1,
              state: "delivered",
              summary: "Fixture outcome",
              acceptance: [
                { criterion: "fixture", status: "passed", evidence: "Deterministic test" },
              ],
              artifacts: [],
              remaining: [],
            },
          },
        ];
      else if (
        source.includes("REPORT_OUTCOME") &&
        !results.some((r: any) => r.toolName === "notify_parent")
      )
        content = [
          {
            type: "toolCall",
            id: "fixture-note",
            name: "notify_parent",
            arguments: { message: "Routine fixture finding", requires_guidance: false },
          },
        ];
      if (source.includes("AUTO_ROUTINE")) {
        const count = results.filter((r: any) => r.toolName === "task_outcome").length;
        const continued = source.includes("One automatic continuation of the same assignment.");
        if (count === 0 || (continued && count === 1)) {
          const partial = count === 0 || source.includes("AUTO_REPEAT");
          content = [
            {
              type: "toolCall",
              id: `fixture-auto-${count}`,
              name: "task_outcome",
              arguments: {
                version: 1,
                state: partial ? "partial" : "delivered",
                summary: partial
                  ? "Routine fixture work remains"
                  : "Automatic continuation finished",
                acceptance: [
                  {
                    criterion: "Routine continuation runs once",
                    status: partial ? "not_run" : "passed",
                    ...(!partial ? { evidence: "Continuation marker observed by provider" } : {}),
                  },
                ],
                artifacts: [],
                remaining: partial ? ["Finish routine fixture"] : [],
                ...(partial
                  ? { next_action: "Finish routine fixture", continuation: "routine" }
                  : {}),
              },
            },
          ];
        }
      }
      if (source.includes("AUTOMATIC_WORKTREE_COORDINATOR_FIXTURE")) {
        const calls = results.filter((r: any) => r.toolName === "subagent");
        const launch = calls.find((r: any) => r.details?.operation === "start");
        const last = calls.at(-1);
        let args: any;
        if (last?.isError)
          content = [
            { type: "text", text: `AUTOMATIC_WORKTREE_NESTED_ERROR ${JSON.stringify(last)}` },
          ];
        else if (!launch)
          args = {
            task: "AUTOMATIC_WORKTREE_LEAF_FIXTURE",
            model: "harness-test/mock:off",
            background: true,
            acceptance: ["Complete the offline non-Goal worktree fixture"],
          };
        else if (last?.details?.operation === "reap")
          content = [{ type: "text", text: "AUTOMATIC_WORKTREE_NESTED_REAP_COMPLETE" }];
        else if (last?.details?.operation === "result")
          args = { operation: "reap", job_id: launch.details.job_id };
        else if (last?.details?.group?.status === "completed")
          args = { operation: "result", job_id: launch.details.job_id };
        else args = { operation: "status", job_id: launch.details.job_id };
        if (args)
          content = [
            {
              type: "toolCall",
              id: `automatic-worktree-${results.length}`,
              name: "subagent",
              arguments: args,
            },
          ];
      }
      // A Goal coordinator that keeps a worker running while a deploy reloads both.
      if (
        process.env.PI_DEDICATED_GOAL_CHILD === "1" &&
        source.includes("DEPLOY_RELOAD_GOAL_FIXTURE")
      ) {
        const state = (globalThis as any).__paeDelegatedChildGoalV1?.snapshot();
        const launch = results.find(
          (r: any) => r.toolName === "subagent" && r.details?.operation === "start",
        );
        const last = results.at(-1);
        const call = (name: string, args: any) => [
          { type: "toolCall", id: `deploy-reload-${results.length}`, name, arguments: args },
        ];
        if (last?.isError)
          content = [{ type: "text", text: `DEPLOY_RELOAD_ERROR ${JSON.stringify(last)}` }];
        else if (!launch)
          content = call("subagent", {
            task: "DEPLOY_RELOAD_LEAF_FIXTURE",
            model: "harness-test/mock:off",
            background: true,
            worktree: false,
            acceptance: ["Finish once the deploy fixture releases it"],
          });
        else if (last?.toolName === "update_progress" || last?.toolName === "goal_complete")
          content = state.goal.tasks.some((step: any) => step.status !== "completed")
            ? call("update_progress", {
                action: "update",
                steps: state.goal.tasks.map((step: any) => ({ ...step, status: "completed" })),
              })
            : last.toolName === "goal_complete"
              ? [{ type: "text", text: "DEPLOY_RELOAD_GOAL_DONE" }]
              : call("goal_complete", {
                  summary: "The worker finished after a deploy reloaded the coordinator.",
                });
        else if (last?.toolName === "subagent" && last.details?.operation === "reap")
          content = call("update_progress", {
            action: "update",
            steps: state.goal.tasks.map((step: any) => ({ ...step, status: "completed" })),
          });
        else if (last?.toolName === "subagent" && last.details?.operation === "status") {
          if (last.details.group?.status === "completed") {
            deployedWorkerManifest = join(
              dirname(last.details.group.children[0].runtime.sessionFile),
              "manifest.json",
            );
            content = call("subagent", { operation: "reap", job_id: launch.details.job_id });
          } else
            content = [
              ...call("goal_wait", { reason: "Wait for the deploy fixture worker" }),
              { type: "text", text: "DEPLOY_RELOAD_WAIT" },
            ];
        } else if (last?.toolName === "goal_wait")
          content = call("subagent", { operation: "status", job_id: launch.details.job_id });
        else
          content = [
            ...call("goal_wait", { reason: "Wait for the deploy fixture worker" }),
            { type: "text", text: "DEPLOY_RELOAD_WAIT" },
          ];
      }
      if (process.env.PI_DEDICATED_GOAL_CHILD === "1" && source.includes("MANAGED_GOAL_FIXTURE")) {
        const state = (globalThis as any).__paeDelegatedChildGoalV1?.snapshot();
        if (!state?.childGoalId) throw new Error("Managed Goal fixture missing engine binding");
        if (source.includes("FINISH_MANAGED_GOAL")) {
          content = state.goal.tasks.some((step: any) => step.status !== "completed")
            ? [
                {
                  type: "toolCall",
                  id: `fixture-goal-progress-${results.length}`,
                  name: "update_progress",
                  arguments: {
                    action: "update",
                    steps: state.goal.tasks.map((step: any) => ({ ...step, status: "completed" })),
                  },
                },
              ]
            : [
                {
                  type: "toolCall",
                  id: `fixture-goal-complete-${results.length}`,
                  name: "goal_complete",
                  arguments: {
                    summary:
                      "Verified ordinary managed Goal lifecycle in the offline native " +
                      "integration fixture.",
                  },
                },
              ];
        } else if (
          source.includes("STEER_MANAGED_GOAL") &&
          !results.some((r: any) => r.toolName === "notify_parent")
        ) {
          content = [
            {
              type: "toolCall",
              id: `fixture-goal-steer-${results.length}`,
              name: "notify_parent",
              arguments: { message: "MANAGED_STEER_ACK", requires_guidance: false },
            },
          ];
        } else
          content = [
            {
              type: "toolCall",
              id: `fixture-goal-wait-${results.length}`,
              name: "goal_wait",
              arguments: { reason: "Await deterministic parent steering" },
            },
            { type: "text", text: "MANAGED_GOAL_WAIT_REPORT" },
          ];
      }
      const message = {
        role: "assistant",
        content,
        api: "openai-completions",
        provider: "harness-test",
        model: (_model as any).id,
        stopReason: content[0]?.type === "toolCall" ? "toolUse" : "stop",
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
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: message };
          // Provider emitted a partial tool-call frame but never completed the
          // assistant response. Pi must not dispatch the tool until stream done.
          if (pauseBeforeOutcome) {
            const manifestPath = process.env[TUI_WORKER_MANIFEST_ENV];
            if (!manifestPath) throw new Error("Paused-stream fixture requires a worker manifest");
            writeFileSync(
              `${manifestPath}.paused-stream.json`,
              JSON.stringify({
                emitted: true,
                toolName: "task_outcome",
                toolCallId: "fixture-paused-outcome",
                timestamp: Date.now(),
              }),
              { mode: 0o600 },
            );
            await new Promise<void>((resolve) => {
              const timer = setTimeout(done, 60_000);
              const abort = () => done();
              function done() {
                clearTimeout(timer);
                options?.signal?.removeEventListener("abort", abort);
                resolve();
              }
              options?.signal?.addEventListener("abort", abort, { once: true });
              if (options?.signal?.aborted) done();
            });
          }
          // Keep the completed worker alive until its idle reload loads the new bundle.
          else if (deployedWorkerManifest) {
            const marker = `${process.env.PI_TUI_ROOT_RESULT}.deployed-bundle`;
            const deadline = Date.now() + 60_000;
            while (!options?.signal?.aborted) {
              const loads = await readFile(marker, "utf8").catch(() => "");
              if (loads.includes(JSON.stringify(deployedWorkerManifest))) {
                const state = JSON.parse(
                  await readFile(join(dirname(deployedWorkerManifest), "state.json"), "utf8"),
                );
                if (state.events.at(-1)?.kind === "ready") break;
              }
              if (Date.now() >= deadline)
                throw new Error("The completed worker did not load the deployed bundle");
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
          }
          // The deploy fixture worker stays busy until the test releases it.
          else if (
            process.env.PI_DEDICATED_GOAL_CHILD === "0" &&
            source.includes("DEPLOY_RELOAD_LEAF_FIXTURE") &&
            !results.length
          ) {
            const release = `${process.env.PI_TUI_ROOT_RESULT}.deploy-release`;
            const deadline = Date.now() + 300_000;
            while (!existsSync(release) && Date.now() < deadline && !options?.signal?.aborted)
              await new Promise((resolve) => setTimeout(resolve, 100));
          }
          // Long enough to exercise active reaping against genuine direct turns.
          else if (source.includes("OWNER_LOSS_HEADLESS")) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(done, 60_000);
              const abort = () => done();
              function done() {
                clearTimeout(timer);
                options?.signal?.removeEventListener("abort", abort);
                resolve();
              }
              options?.signal?.addEventListener("abort", abort, { once: true });
              if (options?.signal?.aborted) done();
            });
          } else
            await new Promise((resolve) =>
              setTimeout(resolve, source.includes("WAIT_FOR_PARENT") ? 8000 : 1000),
            );
          if (options?.signal?.aborted)
            yield {
              type: "error",
              reason: "aborted",
              error: { ...message, stopReason: "aborted" },
            };
          else yield { type: "done", reason: message.stopReason, message };
        },
        result: async () => message,
      } as any;
    },
  } as any;
  pi.registerProvider("harness-test", config);
  // A second provider only for end-to-end routing scenarios, so a session can switch provider.
  if (process.env[E2E_CHANNEL_ROOT]) pi.registerProvider("harness-test-b", config);
}
