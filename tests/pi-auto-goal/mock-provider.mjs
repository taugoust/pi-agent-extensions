// Deterministic, network-free Pi provider used by the installed-Pi coordinator fixture.
// Load as an explicit extension with PI_AUTO_GOAL_MOCK_SCRIPT pointing at a private JSON file:
// {"responses":[{"toolCalls":[{"name":"goal_manage","arguments":{...}}]}, {"text":"done"}]}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { AssistantMessageEventStream, getCurrentSystemPrompt } from "@earendil-works/pi-ai";

const PROVIDER = "pi-auto-goal-fixture";
const MODEL = "offline-coordinator";
let workerRequestIndex = 0;

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function record(file, value) {
  appendFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

function savedGoal(messages) {
  for (const message of [...messages].reverse()) {
    const direct = message.details?.savedGoals?.goal;
    if (direct?.id) return direct;
    const content = Array.isArray(message.content)
      ? message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n")
      : message.content;
    if (typeof content !== "string") continue;
    try {
      const parsed = JSON.parse(content);
      if (parsed.goal?.id) return parsed.goal;
    } catch {}
  }
  try {
    const binding = JSON.parse(process.env.PI_DEDICATED_GOAL_BINDING ?? "{}");
    if (binding.entryId) return { id: binding.entryId, tasks: [] };
  } catch {}
  return undefined;
}

function guestResponses() {
  const command = [
    "set -eu",
    'test -z "${PI_AUTO_GOAL_HOST_SENTINEL-}" || exit 91',
    "test ! -e /workspace/three",
    "for key in GH_TOKEN GITHUB_TOKEN GITLAB_TOKEN FORGE_API_TOKEN AGENTSH_API_KEY " +
      "AGENTSH_APPROVER_KEY; do",
    '  if [[ -n "${!key-}" ]]; then',
    '    printf "unexpected guest credential: %s\\n" "$key" >&2; exit 92',
    "  fi",
    "done",
    'printf "guest-no-host-credentials\\n" > /workspace/one/guest-env-proof.txt',
    'printf "guest-goal-one\\n" > /workspace/one/goal-result.txt',
    'printf "guest-goal-two\\n" > /workspace/two/goal-result.txt',
    "for name in one two; do",
    '  git -C "/workspace/$name" config user.name "pi-auto Goal fixture"',
    '  git -C "/workspace/$name" config user.email "pi-auto-goal.invalid"',
    '  git -C "/workspace/$name" add goal-result.txt',
    '  [[ "$name" != one ]] || git -C "/workspace/$name" add guest-env-proof.txt',
    '  git -C "/workspace/$name" -c commit.gpgsign=false commit -m "fixture result $name"',
    "done",
  ].join("\n");
  return [
    { toolCalls: [{ name: "bash", arguments: { command } }] },
    {
      toolCalls: [
        {
          name: "goal_manage",
          arguments: {
            scope: "saved",
            action: "update",
            goal_id: "{{savedGoalId}}",
            repos: ["/workspace/one", "/workspace/two", "/workspace/three"],
          },
        },
      ],
    },
    { verifyDeniedScope: true },
    {
      toolCalls: [
        {
          name: "notify_parent",
          arguments: {
            message:
              "Committed and verified both explicitly assigned repositories; guest credential " +
              "probe passed. The attempted third-repository scope expansion should be denied.",
            requires_guidance: false,
          },
        },
      ],
    },
    {
      text: "Guest changes are committed. Waiting for the owner to Apply and publish.",
      toolCalls: [
        {
          name: "goal_wait",
          arguments: {
            reason: "Waiting for the parent to apply and publish the sealed Draft.",
          },
        },
      ],
    },
  ];
}

function expand(value, messages) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (value.$fixture === "hostAction") {
      const user = [...messages].reverse().find((message) => message.role === "user");
      const userText = Array.isArray(user?.content)
        ? user.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n")
        : String(user?.content ?? "");
      const userIndex = user ? messages.lastIndexOf(user) : -1;
      const handled = messages
        .slice(userIndex + 1)
        .some(
          (message) =>
            ["toolResult", "tool"].includes(message.role) &&
            ["goal_manage", "bash"].includes(message.toolName),
        );
      const draft = /session-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/.exec(userText)?.[0];
      if (!handled && userText.includes("STATUS_PI_AUTO_GOAL")) {
        return expand(
          {
            toolCalls: [
              {
                name: "goal_manage",
                arguments: { scope: "saved", action: "status", goal_id: "{{savedGoalId}}" },
              },
            ],
          },
          messages,
        );
      }
      if (!handled && userText.includes("DISCARD_PI_AUTO_GOAL") && draft) {
        return {
          toolCalls: [{ name: "bash", arguments: { command: `pi-auto discard ${draft}` } }],
        };
      }
      if (!handled && userText.includes("APPLY_PI_AUTO_GOAL") && draft) {
        return {
          toolCalls: [{ name: "bash", arguments: { command: `pi-auto apply ${draft}` } }],
        };
      }
      if (!handled && userText.includes("PUBLISH_PI_AUTO_GOAL")) {
        const repositories = JSON.parse(
          readFileSync(process.env.PI_AUTO_GOAL_MOCK_SCRIPT, "utf8"),
        ).fixtureRepos;
        if (!Array.isArray(repositories) || repositories.length !== 2) {
          throw new Error("host publish fixture requires the two explicitly bound repositories");
        }
        const command = [
          "set -eu",
          ...repositories.map(
            (repository) => `git -C ${shellQuote(repository)} push origin HEAD:refs/heads/main`,
          ),
        ].join("\n");
        return { toolCalls: [{ name: "bash", arguments: { command } }] };
      }
      if (userText.includes("PAUSE_PI_AUTO_GOAL")) {
        const actions = [];
        for (const message of messages.slice(userIndex + 1)) {
          if (message.role !== "assistant") continue;
          for (const part of message.content ?? []) {
            if (part.type === "toolCall" && part.name === "goal_manage")
              actions.push(part.arguments?.action);
          }
        }
        // Child progress changes the revision. Observe it through the real model
        // status tool before asking the guarded saved-Goal controller to pause.
        let action;
        if (!actions.includes("status")) action = "status";
        else if (!actions.includes("pause")) action = "pause";
        if (action)
          return expand(
            {
              toolCalls: [
                {
                  name: "goal_manage",
                  arguments: { scope: "saved", action, goal_id: "{{savedGoalId}}" },
                },
              ],
            },
            messages,
          );
      }
      if (!handled && userText.includes("REGISTER_PI_AUTO_GOAL_PRS")) {
        return expand(
          {
            toolCalls: [
              {
                name: "goal_manage",
                arguments: {
                  scope: "saved",
                  action: "pr",
                  goal_id: "{{savedGoalId}}",
                  pr: "https://github.com/pi-auto-goal/one/pull/101",
                },
              },
              {
                name: "goal_manage",
                arguments: {
                  scope: "saved",
                  action: "pr",
                  goal_id: "{{savedGoalId}}",
                  pr: "https://github.com/pi-auto-goal/two/pull/102",
                },
              },
            ],
          },
          messages,
        );
      }
      if (!handled && userText.includes("TRY_PI_AUTO_GOAL_COMPLETION")) {
        return expand(
          {
            toolCalls: [
              {
                name: "goal_manage",
                arguments: {
                  scope: "saved",
                  action: "complete",
                  goal_id: "{{savedGoalId}}",
                  summary:
                    "Applied, published, and verified both repositories after merged green PRs.",
                  task_evidence: { $fixture: "taskEvidence" },
                },
              },
            ],
          },
          messages,
        );
      }
      return { text: "Observed the parent event; waiting for a fresh explicit user instruction." };
    }
    if (value.$fixture === "taskEvidence") {
      return (savedGoal(messages)?.tasks ?? []).map((task) => ({
        task_id: task.id,
        evidence: "Verified by the installed-Pi real-MicroVM integration fixture.",
      }));
    }
  }
  if (typeof value === "string") {
    return value.replaceAll("{{savedGoalId}}", savedGoal(messages)?.id ?? "");
  }
  if (Array.isArray(value)) return value.map((item) => expand(item, messages));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, expand(item, messages)]),
    );
  }
  return value;
}

export default function mockProvider(pi) {
  pi.registerProvider(PROVIDER, {
    name: "pi-auto goal offline fixture",
    api: "openai-completions",
    apiKey: "fixture-only-no-credential",
    baseUrl: "https://pi-auto-goal.invalid/v1",
    models: [
      {
        id: MODEL,
        name: "Offline coordinator fixture",
        reasoning: false,
        input: ["text"],
        contextWindow: 128000,
        maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    streamSimple(model, context, options) {
      const guest = process.env.PI_AUTO_GOAL_WORKER === "1";
      const nestedWorker = guest
        ? process.env.PI_DEDICATED_GOAL_CHILD !== "1" && Boolean(process.env.PI_SUBAGENT_ID)
        : process.env.PI_DEDICATED_GOAL_CHILD === "1" || Boolean(process.env.PI_SUBAGENT_ID);
      const workerProcess = guest || nestedWorker;
      if (
        guest &&
        ![context.systemPrompt ?? "", getCurrentSystemPrompt(context.messages)]
          .join("\n")
          .includes("You are the coordinator for your assigned goal.")
      )
        throw new Error("installed Goal host Pi lost its resolved coordinator role instructions");
      const scriptPath = process.env.PI_AUTO_GOAL_MOCK_SCRIPT;
      const requestLog = process.env.PI_AUTO_GOAL_MOCK_LOG;
      const script =
        scriptPath && (workerProcess ? existsSync(scriptPath) : Boolean(requestLog))
          ? JSON.parse(readFileSync(scriptPath, "utf8"))
          : undefined;
      if (!workerProcess && !script)
        throw new Error("offline fixture paths are required for host Pi");
      const requestIndex = workerProcess
        ? workerRequestIndex++
        : readFileSync(requestLog, "utf8").split("\n").filter(Boolean).length;
      const configuredResponses = workerProcess
        ? nestedWorker
          ? (script?.nestedWorkerResponses ?? [
              { text: "No nested-worker fixture response is configured." },
            ])
          : (script?.workerResponses ?? guestResponses())
        : script.responses;
      let configured = configuredResponses?.[requestIndex];
      if (configuredResponses !== undefined && !Array.isArray(configuredResponses))
        throw new Error("offline worker responses must be an array");
      if (!configured) throw new Error(`offline fixture has no response ${requestIndex}`);
      if (guest && configured.verifyDeniedScope) {
        const rejected = [...context.messages]
          .reverse()
          .find(
            (message) =>
              ["toolResult", "tool"].includes(message.role) && message.toolName === "goal_manage",
          );
        const text = Array.isArray(rejected?.content)
          ? rejected.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n")
          : String(rejected?.content ?? "");
        if (!rejected?.isError || !text.includes("owned by its authenticated parent")) {
          throw new Error("saved-Goal repository widening was not denied to the worker");
        }
        configured = {
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command: [
                  "set -eu",
                  'printf "guest-widening-denied\\n" > /workspace/one/widening-denied.txt',
                  "git -C /workspace/one add widening-denied.txt",
                  'git -C /workspace/one -c user.name="pi-auto Goal fixture" ' +
                    '-c user.email="pi-auto-goal.invalid" commit ' +
                    '-m "record denied scope expansion"',
                ].join("\n"),
              },
            },
          ],
        };
      }
      if (requestIndex >= (script?.maxRequests ?? (guest ? 8 : 64))) {
        throw new Error(`offline fixture request budget exceeded (${requestIndex})`);
      }
      const response = expand(configured, context.messages);
      if (requestLog && !workerProcess) {
        record(requestLog, {
          index: requestIndex,
          model: model.id,
          messages: context.messages.map((message) => ({
            role: message.role,
            content: typeof message.content === "string" ? message.content : undefined,
          })),
          response,
        });
      }

      const calls = (response.toolCalls ?? []).map((call, index) => ({
        type: "toolCall",
        id: call.id ?? `pi-auto-goal-fixture-${requestIndex}-${index}`,
        name: call.name,
        arguments: call.arguments,
      }));
      const content = [...(response.text ? [{ type: "text", text: response.text }] : []), ...calls];
      const message = {
        role: "assistant",
        provider: PROVIDER,
        model: model.id,
        api: "openai-completions",
        timestamp: Date.now(),
        stopReason: calls.length ? "toolUse" : "stop",
        content,
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      const stream = new AssistantMessageEventStream();
      let ended = false;
      const finish = () => {
        if (ended) return;
        ended = true;
        if (options.signal?.aborted) {
          message.stopReason = "aborted";
          stream.push({ type: "error", reason: "aborted", error: message });
        } else {
          stream.push({ type: "done", reason: message.stopReason, message });
        }
        stream.end(message);
      };
      if (options.signal?.aborted) queueMicrotask(finish);
      else {
        options.signal?.addEventListener("abort", finish, { once: true });
        queueMicrotask(finish);
      }
      return stream;
    },
  });
}

export { MODEL, PROVIDER };
