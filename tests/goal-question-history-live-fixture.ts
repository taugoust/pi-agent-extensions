/** Explicit offline live fixture. Load only in an env -i private tmux/state root. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendFileSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { TaskwarriorGoalBackend } from "../workflows/taskwarrior-goal-backend.ts";

export default function proof(pi: ExtensionAPI) {
  const root = process.env.PI_GOAL_HISTORY_PROOF;
  assert.ok(root?.startsWith("/tmp/pae-goal-history-800-"));
  const privateStore = {
    taskData: join(root, "tasks"),
    taskBinary: "task",
    flockBinary: "flock",
    nodeBinary: process.execPath,
  };
  let serial = 0;
  pi.registerTool({
    name: "history_proof_inspect",
    label: "Inspect private proof",
    parameters: Type.Object({ finish: Type.Optional(Type.Boolean()) }),
    async execute(_id, params, _signal, _update, ctx) {
      const service = (globalThis as any).__paeWorkflowsV1;
      const snapshot = await service.handle({
        operation: "snapshot",
        sessionId: ctx.sessionManager.getSessionId(),
        serviceEpoch: service.serviceEpoch,
      });
      const entry = snapshot.delegatedGoals.entries[0];
      const status = await ctx.executeTool("goal_manage", {
        scope: "saved",
        action: "status",
        goal_id: entry.id,
      });
      assert.equal(status.isError, false);
      const saved = status.result.details.savedGoals.goal;
      const listed = await ctx.executeTool("guidance", { operation: "list", limit: 4 });
      assert.equal(listed.isError, false);
      const pending = JSON.parse(listed.result.content[0].text).records.filter(
        (record: any) => record.status === "pending",
      );
      const history = saved.story?.questionHistory ?? [];
      const answered = history.filter((event: any) => event.kind === "answered");
      const currentPath = join(root, "current-status.json");
      const current = existsSync(currentPath)
        ? JSON.parse(readFileSync(currentPath, "utf8"))
        : undefined;
      const complete =
        ["questionnaire", "guidance", "legacy"].every((path) =>
          answered.some((event: any) => event.path === path),
        ) &&
        current?.savedGoalId === entry.id &&
        current.goal.questionHistory?.length === history.length;
      if (params.finish) {
        assert.equal(complete, true);
        assert.deepEqual(entry.story.questionHistory, history);
        assert.equal(privateStore.taskData, join(root, "tasks"));
        const restarted = new TaskwarriorGoalBackend(
          ctx.sessionManager.getSessionId(),
          privateStore,
        ).load().entries[0];
        assert.deepEqual(restarted.story?.questionHistory, history);
        const prefix = existsSync(join(root, "proof.json")) ? "restart-" : "";
        writeFileSync(
          join(root, `${prefix}actual-story.json`),
          JSON.stringify(saved.story, null, 2),
        );
        writeFileSync(
          join(root, `${prefix}proof.json`),
          JSON.stringify(
            {
              sessionId: ctx.sessionManager.getSessionId(),
              sessionFile: ctx.sessionManager.getSessionFile(),
              at: Date.now(),
              taskData: privateStore.taskData,
              current,
              snapshot,
              status: saved,
              history,
              complete,
            },
            null,
            2,
          ),
        );
        ctx.shutdown();
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ pending, history, complete, child: saved.child }),
          },
        ],
        details: {
          pending,
          history,
          complete,
          child: saved.child,
          finished: params.finish === true,
        },
      };
    },
  });
  pi.on("tool_execution_end", (event, ctx) => {
    if (
      process.env.PI_DEDICATED_GOAL_CHILD === "1" &&
      event.toolName === "goal_manage" &&
      !event.isError
    ) {
      writeFileSync(
        join(root, "current-status.json"),
        JSON.stringify(
          {
            savedGoalId: (globalThis as any).__paeDelegatedChildGoalV1.snapshot().entryId,
            goal: (event.result as any).details.goal,
          },
          null,
          2,
        ),
      );
    }
    appendFileSync(
      join(root, "tools.jsonl"),
      JSON.stringify({
        sessionId: ctx.sessionManager.getSessionId(),
        child: process.env.PI_DEDICATED_GOAL_CHILD,
        name: event.toolName,
        args: event.args,
        error: event.isError,
        result: event.result,
      }) + "\n",
    );
  });
  pi.registerProvider("harness-test", {
    baseUrl: "http://127.0.0.1:1/never-contacted",
    apiKey: "offline",
    api: "openai-completions",
    models: ["mock", "gpt-6.1-sol"].map((id) => ({
      id,
      name: id,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 131072,
      maxTokens: 1024,
    })),
    streamSimple(model: any, context: any) {
      const results = context.messages.filter((message: any) => message.role === "toolResult");
      const has = (name: string) => results.some((result: any) => result.toolName === name);
      const source = JSON.stringify(context.messages);
      let name: string | undefined,
        args: any,
        text = "Await the next real question";
      if (process.env.PI_DEDICATED_GOAL_CHILD === "1") {
        if (!has("questionnaire")) {
          name = "questionnaire";
          args = {
            questions: [
              {
                id: "choice",
                prompt: "Choose the private proof option",
                allowOther: false,
                options: [{ value: "a", label: "A" }],
              },
            ],
          };
        } else if (!has("request_guidance")) {
          name = "request_guidance";
          args = { prompt: "Which private implementation?" };
        } else if (!has("notify_parent")) {
          name = "notify_parent";
          args = { message: "Which legacy private implementation?", requires_guidance: true };
        } else if (source.includes("legacy-live-answer") && !has("goal_manage")) {
          name = "goal_manage";
          args = { action: "status" };
        } else if (!source.includes("legacy-live-answer")) {
          name = "goal_wait";
          args = { reason: "Await the legacy reply" };
        } else if (
          results.filter((result: any) => result.toolName === "notify_parent").length < 2
        ) {
          name = "notify_parent";
          args = { message: "Current Goal history verified", wake_parent: true };
        } else {
          name = "goal_wait";
          args = { reason: "Private proof completed" };
        }
      } else {
        const manages = results.filter((result: any) => result.toolName === "goal_manage");
        const create = manages.find(
          (result: any) => result.details?.savedGoals?.goal?.status === "paused",
        );
        const start = manages.find(
          (result: any) => result.details?.savedGoals?.goal?.status === "active",
        );
        const last = results.at(-1);
        const user = context.messages.findLast((message: any) => message.role === "user");
        const restart =
          JSON.stringify(user).includes("RESTART_HISTORY_PROOF") &&
          user.timestamp > (last?.timestamp ?? 0);
        if (last?.isError && last.toolName !== "history_proof_inspect")
          throw Error(`Proof tool failed ${JSON.stringify(last)}`);
        if (restart || last?.isError) {
          name = "history_proof_inspect";
          args = { finish: true };
        } else if (!create) {
          name = "goal_manage";
          args = {
            scope: "saved",
            action: "create",
            objective: "GOAL_HISTORY_LIVE",
            brief: "Exercise actual question tool registrations",
          };
        } else if (!start) {
          name = "goal_manage";
          args = { scope: "saved", action: "start", goal_id: create.details.savedGoals.goal.id };
        } else if (last?.toolName === "history_proof_inspect") {
          const { pending, history, complete, child } = last.details;
          if (last.details.finished) text = "Private proof verified";
          else if (complete) {
            name = "history_proof_inspect";
            args = { finish: true };
          } else if (pending.length) {
            name = "guidance";
            args =
              pending[0].input.kind === "human"
                ? { operation: "human", handle: pending[0].handle }
                : {
                    operation: "reply",
                    handle: pending[0].handle,
                    replyId: `proof-${++serial}`,
                    guidance: "Use the private existing design",
                  };
          } else if (
            history.some((event: any) => event.path === "legacy" && event.kind === "asked") &&
            !history.some((event: any) => event.path === "legacy" && event.kind === "answered")
          ) {
            name = "subagent";
            args = {
              operation: "prompt",
              child_id: child.childId,
              message: "legacy-live-answer",
              wait_for_response: false,
            };
          }
        } else {
          name = "history_proof_inspect";
          args = {};
        }
      }
      const message = {
        role: "assistant",
        content: name
          ? [
              ...(name === "goal_wait" ? [{ type: "text", text: "Await the legacy reply" }] : []),
              { type: "toolCall", id: `proof-${++serial}`, name, arguments: args },
            ]
          : [{ type: "text", text }],
        api: "openai-completions",
        provider: "harness-test",
        model: model.id,
        stopReason: name ? "toolUse" : "stop",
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
          yield { type: "done", reason: message.stopReason, message };
        },
        result: async () => message,
      } as any;
    },
  });
}
