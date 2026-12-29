import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const compiledRoot = process.argv[2];
const moduleUrl = pathToFileURL(path.join(compiledRoot, "subagent-finalizer/index.js")).href;
const imported = await import(moduleUrl);
const subagentFinalizer = imported.default?.default ?? imported.default ?? imported;
const deadlineEnv =
  imported.AGENTSH_SUBAGENT_DEADLINE_ENV ?? imported.default?.AGENTSH_SUBAGENT_DEADLINE_ENV;
assert.equal(
  typeof subagentFinalizer,
  "function",
  "subagent-finalizer did not export an extension function",
);

function createPi() {
  const handlers = new Map();
  const sent = [];
  return {
    handlers,
    sent,
    on(event, handler) {
      const current = handlers.get(event) ?? [];
      current.push(handler);
      handlers.set(event, current);
    },
    sendUserMessage(content, options) {
      sent.push({ content, options });
    },
    sendMessage(message, options) {
      sent.push({ ...message, options });
    },
  };
}

function turn(stopReason = "toolUse") {
  return {
    type: "turn_end",
    turnIndex: 1,
    message: { role: "assistant", stopReason },
    toolResults: [],
  };
}

function context(percent) {
  return {
    getContextUsage() {
      return { tokens: percent === null ? null : percent * 2000, contextWindow: 200000, percent };
    },
  };
}

const oldAgentSHId = process.env.AGENTSH_SUBAGENT_ID;
const oldPiId = process.env.PI_SUBAGENT_ID;
const oldDeadline = process.env[deadlineEnv];
try {
  delete process.env.AGENTSH_SUBAGENT_ID;
  delete process.env.PI_SUBAGENT_ID;
  delete process.env[deadlineEnv];

  const parentPi = createPi();
  subagentFinalizer(parentPi);
  assert.equal(
    parentPi.handlers.size,
    0,
    "top-level Pi unexpectedly enabled the subagent finalizer",
  );

  process.env.AGENTSH_SUBAGENT_ID = "subagent-test";
  const agentShPi = createPi();
  subagentFinalizer(agentShPi);
  const handler = agentShPi.handlers.get("turn_end")?.[0];
  assert.equal(typeof handler, "function", "AgentSH subagent did not register a turn_end handler");

  await handler(turn(), context(null));
  await handler(turn(), context(90));
  await handler(turn("stop"), context(95));
  assert.equal(agentShPi.sent.length, 0, "finalizer fired without a continuing turn above 90%");

  await handler(turn(), context(90.01));
  assert.equal(agentShPi.sent.length, 1);
  assert.equal(agentShPi.sent[0].options.deliverAs, "steer");
  assert.equal(agentShPi.sent[0].customType, "subagent-finalizer");
  assert.equal(agentShPi.sent[0].options.triggerTurn, true);

  await handler(turn(), context(99));
  assert.equal(agentShPi.sent.length, 1, "finalizer sent more than one urgent message");

  delete process.env[deadlineEnv];
  delete process.env.AGENTSH_SUBAGENT_ID;
  process.env.PI_SUBAGENT_ID = "native-subagent-test";
  const nativePi = createPi();
  subagentFinalizer(nativePi);
  const nativeHandler = nativePi.handlers.get("turn_end")?.[0];
  assert.equal(
    typeof nativeHandler,
    "function",
    "native subagent did not register a turn_end handler",
  );
  await nativeHandler(turn("length"), context(91));
  assert.equal(
    nativePi.sent.length,
    1,
    "length-limited native subagent did not receive the urgent message",
  );
} finally {
  if (oldAgentSHId === undefined) delete process.env.AGENTSH_SUBAGENT_ID;
  else process.env.AGENTSH_SUBAGENT_ID = oldAgentSHId;
  if (oldPiId === undefined) delete process.env.PI_SUBAGENT_ID;
  else process.env.PI_SUBAGENT_ID = oldPiId;
  if (oldDeadline === undefined) delete process.env[deadlineEnv];
  else process.env[deadlineEnv] = oldDeadline;
}
