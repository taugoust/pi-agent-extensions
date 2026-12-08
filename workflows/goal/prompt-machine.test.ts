import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type Event, type State } from "./prompt-machine.ts";
import type { ActiveGoal } from "./persistence.js";
import type { ContinuationTicket } from "./runtime.js";

const goal = (overrides: Partial<ActiveGoal> = {}): ActiveGoal =>
  ({
    id: "goal-1",
    status: "active",
    activationId: "activation-1",
    ...overrides,
  }) as ActiveGoal;
const ticket = (overrides: Partial<ContinuationTicket> = {}): ContinuationTicket => ({
  goalId: "goal-1",
  activationId: "activation-1",
  iteration: 2,
  marker: "goal-1:activation-1:2",
  prompt: "Continue the goal\n\n<!-- pi-goal-continuation:goal-1:activation-1:2 -->",
  ...overrides,
});
const empty = (overrides: Partial<State> = {}): State => ({
  activeGoal: goal(),
  pendingGoalPromptMarkers: new Map(),
  claimedGoalPromptMarkers: new Map(),
  cancelledGoalPromptMarkers: new Map(),
  cancelledContinuationMarkers: new Map(),
  claimedContinuationMarkers: new Map(),
  pendingNonGoalInputs: [],
  ...overrides,
});
const goalPrompt = (marker: string, suffix = "") =>
  `Do the task\n\n<!-- pi-goal-prompt:${marker} -->${suffix}`;
const continuationPrompt = (marker: string, suffix = "") =>
  `Continue\n\n<!-- pi-goal-continuation:${marker} -->${suffix}`;

function assertDoesNotMutate(previous: State, event: Event) {
  const before = {
    intent: previous.continuationIntent,
    delivery: previous.continuationDelivery,
    pendingGoals: [...previous.pendingGoalPromptMarkers],
    claimedGoals: [...previous.claimedGoalPromptMarkers],
    cancelledGoals: [...previous.cancelledGoalPromptMarkers],
    cancelledContinuations: [...previous.cancelledContinuationMarkers],
    claimedContinuations: [...previous.claimedContinuationMarkers],
    manual: [...previous.pendingNonGoalInputs],
  };
  step(previous, event);
  assert.equal(previous.continuationIntent, before.intent);
  assert.equal(previous.continuationDelivery, before.delivery);
  assert.deepEqual([...previous.pendingGoalPromptMarkers], before.pendingGoals);
  assert.deepEqual([...previous.claimedGoalPromptMarkers], before.claimedGoals);
  assert.deepEqual([...previous.cancelledGoalPromptMarkers], before.cancelledGoals);
  assert.deepEqual([...previous.cancelledContinuationMarkers], before.cancelledContinuations);
  assert.deepEqual([...previous.claimedContinuationMarkers], before.claimedContinuations);
  assert.deepEqual(previous.pendingNonGoalInputs, before.manual);
}

test("owned_send checks current goal identity before workflow ownership", () => {
  const matching = step(empty(), { type: "owned_send", goalId: "goal-1", ownsWorkflow: true });
  assert.equal(matching.accepted, true);
  const unownedState = empty();
  const unownedEvent = { type: "owned_send" as const, goalId: "goal-1", ownsWorkflow: false };
  const unowned = step(unownedState, unownedEvent);
  assert.equal(unowned.reason, "unowned");
  assertDoesNotMutate(unownedState, unownedEvent);
  const staleState = empty();
  const staleEvent = { type: "owned_send" as const, goalId: "other-goal", ownsWorkflow: false };
  const stale = step(staleState, staleEvent);
  assert.equal(stale.reason, "stale");
  assertDoesNotMutate(staleState, staleEvent);
  assertDoesNotMutate(empty(), { type: "owned_send", goalId: "goal-1", ownsWorkflow: true });
});

test("owned_sent retains current sends and drops failed, stale or unowned markers", () => {
  const pending = { goalId: "goal-1", resetSafetyEpoch: false, fingerprint: "fp", prompt: "owned" };
  const successState = empty({ pendingGoalPromptMarkers: new Map([["m", pending]]) });
  const success = step(successState, {
    type: "owned_sent",
    marker: "m",
    sent: true,
    current: true,
    ownsWorkflow: true,
  });
  assert.equal(success.accepted, true);
  assert.equal(success.state.pendingGoalPromptMarkers.has("m"), true);
  assertDoesNotMutate(successState, {
    type: "owned_sent",
    marker: "m",
    sent: true,
    current: true,
    ownsWorkflow: true,
  });

  const rejected: Event[] = [
    { type: "owned_sent", marker: "m", sent: false, current: true, ownsWorkflow: true },
    { type: "owned_sent", marker: "m", sent: true, current: false, ownsWorkflow: true },
    { type: "owned_sent", marker: "m", sent: true, current: true, ownsWorkflow: false },
  ];
  for (const event of rejected) {
    const state = empty({ pendingGoalPromptMarkers: new Map([["m", pending]]) });
    const result = step(state, event);
    assert.equal(result.accepted, false);
    assert.equal(result.reason, "stale");
    assert.equal(result.state.pendingGoalPromptMarkers.has("m"), false);
    assert.equal(state.pendingGoalPromptMarkers.has("m"), true);
    assertDoesNotMutate(state, event);
  }
  const absentMarker = step(empty(), {
    type: "owned_sent",
    marker: "missing",
    sent: false,
    current: false,
    ownsWorkflow: false,
  });
  assert.equal(absentMarker.reason, "stale");
  assert.equal(absentMarker.state.pendingGoalPromptMarkers.size, 0);
});

test("has_work reports matching continuation intent or delivery only", () => {
  assert.equal(
    step(empty({ continuationIntent: ticket() }), {
      type: "has_work",
      goalId: "goal-1",
    }).accepted,
    true,
  );
  assert.equal(
    step(empty({ continuationDelivery: ticket() }), {
      type: "has_work",
      goalId: "goal-1",
    }).accepted,
    true,
  );
  const missing = step(empty({ continuationIntent: ticket() }), {
    type: "has_work",
    goalId: "other-goal",
  });
  assert.equal(missing.reason, "absent");
  assertDoesNotMutate(empty({ continuationIntent: ticket() }), {
    type: "has_work",
    goalId: "other-goal",
  });
  const noWork = empty();
  const noWorkEvent = { type: "has_work" as const, goalId: "goal-1" };
  assert.equal(step(noWork, noWorkEvent).reason, "absent");
  assertDoesNotMutate(noWork, noWorkEvent);
});

test("timer_current checks generation, shared activation identity, goal, and ownership", () => {
  const active = goal();
  const event: Event = {
    type: "timer_current",
    generation: 4,
    menuGeneration: 4,
    activation: goal(),
    goalId: "goal-1",
    ownsWorkflow: true,
  };
  assert.equal(step(empty({ activeGoal: active }), event).accepted, true);
  const rejected: Event[] = [
    { ...event, generation: 3 },
    { ...event, activation: undefined },
    { ...event, activation: goal({ activationId: "old-activation" }) },
    { ...event, activation: goal({ id: "other-goal" }) },
    { ...event, goalId: "other-goal" },
    { ...event, ownsWorkflow: false },
  ];
  for (const invalid of rejected) {
    const state = empty({ activeGoal: active });
    const result = step(state, invalid);
    assert.equal(result.reason, "stale");
    assertDoesNotMutate(state, invalid);
  }
  assert.equal(step(empty({ activeGoal: undefined }), event).reason, "stale");
});

test("request admits an owned request and rejects unowned, waiting, and duplicate requests", () => {
  const request: Event = { type: "request", ticket: ticket(), ownsWorkflow: true };
  const requested = step(empty(), request);
  assert.equal(requested.accepted, true);
  assert.deepEqual(requested.state.continuationIntent, ticket());
  const waitingState = empty({ activeGoal: goal({ waiting: { reason: "external" } }) });
  assert.equal(step(waitingState, { ...request, waiting: false }).accepted, true);
  assert.equal(step(empty(), { ...request, waiting: true }).reason, "waiting");
  const cases: [State, Event, string][] = [
    [empty(), { ...request, ownsWorkflow: false }, "unowned"],
    [
      empty({ activeGoal: goal({ waiting: { until: 10 } as ActiveGoal["waiting"] }) }),
      request,
      "waiting",
    ],
    [empty({ continuationIntent: ticket() }), request, "duplicate"],
    [empty({ continuationDelivery: ticket() }), request, "duplicate"],
  ];
  for (const [state, event, reason] of cases) {
    assert.equal(step(state, event).reason, reason);
    assertDoesNotMutate(state, event);
  }
});

test("dispatch rejects precedence and validity conditions and transfers intent to delivery", () => {
  const dispatch: Event = {
    type: "dispatch",
    ownsWorkflow: true,
    quitting: false,
    idle: true,
    pendingMessages: false,
    toolsAvailable: true,
    limited: false,
  };
  const withIntent = (overrides: Partial<State> = {}) =>
    empty({ continuationIntent: ticket(), ...overrides });
  const cases: [State, Event, string][] = [
    [withIntent(), { ...dispatch, quitting: true }, "quitting"],
    [withIntent(), { ...dispatch, ownsWorkflow: false }, "unowned"],
    [empty(), dispatch, "absent"],
    [withIntent(), { ...dispatch, toolsAvailable: false }, "tools_unavailable"],
    [withIntent({ activeGoal: goal({ activationId: "other" }) }), dispatch, "stale"],
    [withIntent({ activeGoal: goal({ status: "paused" }) }), dispatch, "stale"],
    [withIntent({ activeGoal: undefined }), dispatch, "stale"],
    [withIntent(), { ...dispatch, limited: true }, "limited"],
    [withIntent(), { ...dispatch, idle: false }, "busy"],
    [withIntent(), { ...dispatch, pendingMessages: true }, "busy"],
  ];
  for (const [state, event, reason] of cases) {
    assert.equal(step(state, event).reason, reason);
    assertDoesNotMutate(state, event);
  }
  const waitingState = withIntent({
    activeGoal: goal({ waiting: { until: 10 } as ActiveGoal["waiting"] }),
  });
  const waitingDispatch = step(waitingState, dispatch);
  assert.equal(waitingDispatch.reason, "stale");
  assert.equal(waitingDispatch.state.continuationIntent, undefined);
  assert.equal(waitingState.continuationIntent?.marker, ticket().marker);

  const accepted = step(withIntent(), dispatch);
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.state.continuationIntent, undefined);
  assert.deepEqual(accepted.state.continuationDelivery, ticket());
});

test("send_failed restores a valid dispatch and ignores an obsolete delivery marker", () => {
  const sent = step(empty({ continuationIntent: ticket() }), {
    type: "dispatch",
    ownsWorkflow: true,
    quitting: false,
    idle: true,
    pendingMessages: false,
    toolsAvailable: true,
    limited: false,
  }).state;
  const restored = step(sent, { type: "send_failed", ticket: ticket() });
  assert.equal(restored.accepted, true);
  assert.equal(restored.state.continuationIntent?.marker, ticket().marker);
  assert.equal(restored.state.continuationDelivery, undefined);
  const race = step(empty({ continuationDelivery: ticket({ marker: "new-marker" }) }), {
    type: "send_failed",
    ticket: ticket(),
  });
  assert.equal(race.accepted, true);
  assert.equal(race.state.continuationDelivery?.marker, "new-marker");
  assert.equal(race.state.continuationIntent?.marker, ticket().marker);
  const stale = step(empty({ continuationDelivery: ticket() }), {
    type: "send_failed",
    ticket: ticket({ activationId: "old-activation" }),
  });
  assert.equal(stale.reason, "stale");
  assert.equal(stale.state.continuationDelivery, undefined);
});

test("activation revocation tombstones pending goals, cancels delivery, and clears claims", () => {
  const pending = {
    goalId: "goal-1",
    activationId: "activation-1",
    resetSafetyEpoch: true,
    fingerprint: "fp",
    prompt: "owned goal prompt",
  };
  const state = empty({
    continuationIntent: ticket({ marker: "intent" }),
    continuationDelivery: ticket({ marker: "delivery" }),
    pendingGoalPromptMarkers: new Map([["goal-marker", pending]]),
    claimedGoalPromptMarkers: new Map([["goal-claim", "fp"]]),
    claimedContinuationMarkers: new Map([["continuation-claim", "fp"]]),
    cancelledGoalPromptMarkers: new Map([["old-goal", "old prompt"]]),
    cancelledContinuationMarkers: new Map([["old-cont", "old continuation"]]),
    pendingNonGoalInputs: [{ behavior: "steer", fingerprint: "manual", resetSafetyEpoch: false }],
  });
  const result = step(state, { type: "revoke_activation" });
  assert.equal(result.accepted, true);
  assert.equal(result.state.continuationIntent, undefined);
  assert.equal(result.state.continuationDelivery, undefined);
  assert.equal(result.state.pendingGoalPromptMarkers.size, 0);
  assert.equal(
    result.state.cancelledContinuationMarkers.get("delivery"),
    ticket({ marker: "delivery" }).prompt,
  );
  assert.equal(result.state.cancelledGoalPromptMarkers.get("goal-marker"), pending.prompt);
  assert.equal(result.state.cancelledGoalPromptMarkers.has("old-goal"), true);
  assert.equal(result.state.cancelledContinuationMarkers.has("old-cont"), true);
  assert.equal(result.state.claimedGoalPromptMarkers.size, 0);
  assert.equal(result.state.claimedContinuationMarkers.size, 0);
  assert.equal(result.state.pendingNonGoalInputs.length, 1);
  assert.equal(state.pendingGoalPromptMarkers.has("goal-marker"), true);
  assert.equal(state.continuationDelivery?.marker, "delivery");
  assertDoesNotMutate(state, { type: "revoke_activation" });
});

test("clear_prompts clears goal/manual records but preserves continuation records", () => {
  const state = empty({
    continuationIntent: ticket(),
    continuationDelivery: ticket(),
    pendingGoalPromptMarkers: new Map([
      [
        "g",
        {
          goalId: "goal-1",
          resetSafetyEpoch: false,
          fingerprint: "fp",
          prompt: "prompt",
        },
      ],
    ]),
    claimedGoalPromptMarkers: new Map([["gc", "fp"]]),
    cancelledGoalPromptMarkers: new Map([["gx", "cancelled"]]),
    claimedContinuationMarkers: new Map([["cc", "fp"]]),
    pendingNonGoalInputs: [{ behavior: "followUp", fingerprint: "f", resetSafetyEpoch: false }],
  });
  const result = step(state, { type: "clear_prompts" });
  assert.equal(result.state.pendingGoalPromptMarkers.size, 0);
  assert.equal(result.state.claimedGoalPromptMarkers.size, 0);
  assert.equal(result.state.cancelledGoalPromptMarkers.size, 0);
  assert.equal(result.state.pendingNonGoalInputs.length, 0);
  assert.equal(result.state.continuationIntent?.marker, ticket().marker);
  assert.equal(result.state.continuationDelivery?.marker, ticket().marker);
  assert.equal(result.state.claimedContinuationMarkers.get("cc"), "fp");
  assert.equal(state.pendingGoalPromptMarkers.size, 1);
  assertDoesNotMutate(state, { type: "clear_prompts" });
});

test("settled clears manual input and claims while retaining pending/cancelled records", () => {
  const state = empty({
    pendingGoalPromptMarkers: new Map([
      [
        "g",
        {
          goalId: "goal-1",
          resetSafetyEpoch: false,
          fingerprint: "fp",
          prompt: "prompt",
        },
      ],
    ]),
    claimedGoalPromptMarkers: new Map([["gc", "fp"]]),
    cancelledGoalPromptMarkers: new Map([["gx", "cancelled"]]),
    claimedContinuationMarkers: new Map([["cc", "fp"]]),
    cancelledContinuationMarkers: new Map([["cx", "cancelled"]]),
    pendingNonGoalInputs: [{ behavior: "steer", fingerprint: "s", resetSafetyEpoch: false }],
  });
  const result = step(state, { type: "settled" });
  assert.equal(result.state.pendingNonGoalInputs.length, 0);
  assert.equal(result.state.claimedGoalPromptMarkers.size, 0);
  assert.equal(result.state.claimedContinuationMarkers.size, 0);
  assert.equal(result.state.pendingGoalPromptMarkers.has("g"), true);
  assert.equal(result.state.cancelledGoalPromptMarkers.has("gx"), true);
  assert.equal(result.state.cancelledContinuationMarkers.has("cx"), true);
  assert.equal(state.pendingNonGoalInputs.length, 1);
  assertDoesNotMutate(state, { type: "settled" });
});

test("cancel retains delivery marker, and clear removes continuation retention", () => {
  const state = empty({ continuationIntent: ticket(), continuationDelivery: ticket() });
  const cancelled = step(state, { type: "cancel" });
  assert.equal(cancelled.state.continuationIntent, undefined);
  assert.equal(cancelled.state.continuationDelivery, undefined);
  assert.equal(cancelled.state.cancelledContinuationMarkers.get(ticket().marker), ticket().prompt);
  assert.equal(state.continuationDelivery?.marker, ticket().marker);
  const cleared = step(cancelled.state, { type: "clear" });
  assert.equal(cleared.state.cancelledContinuationMarkers.size, 0);
  assert.equal(cleared.state.claimedContinuationMarkers.size, 0);
});

test("goal and continuation cancellation retain at most twenty entries", () => {
  let state = empty();
  for (let i = 0; i < 21; i++) {
    state = step(state, { type: "cancel_goal", marker: `g${i}`, prompt: `p${i}` }).state;
  }
  assert.equal(state.cancelledGoalPromptMarkers.size, 20);
  assert.equal(state.cancelledGoalPromptMarkers.has("g0"), false);
  assert.equal(state.cancelledGoalPromptMarkers.has("g20"), true);
  state = empty({ continuationDelivery: ticket() });
  for (let i = 0; i < 21; i++) {
    state = step(state, { type: "cancel" }).state;
    state = { ...state, continuationDelivery: ticket({ marker: `m${i}`, prompt: `p${i}` }) };
  }
  state = step(state, { type: "cancel" }).state;
  assert.equal(state.cancelledContinuationMarkers.size, 20);
  assert.equal(state.cancelledContinuationMarkers.has("m0"), false);
  assert.equal(state.cancelledContinuationMarkers.has("m20"), true);
  state = empty();
  for (let i = 0; i < 21; i++) {
    state = step(state, {
      type: "remember_goal",
      marker: `r${i}`,
      pending: {
        goalId: "goal-1",
        resetSafetyEpoch: false,
        fingerprint: `f${i}`,
        prompt: `prompt${i}`,
      },
    }).state;
  }
  assert.equal(state.pendingGoalPromptMarkers.size, 20);
  assert.equal(state.pendingGoalPromptMarkers.has("r0"), false);
  assert.equal(state.pendingGoalPromptMarkers.has("r20"), true);
  state = empty();
  for (let i = 0; i < 21; i++) {
    state = step(state, {
      type: "queue_manual",
      pending: {
        behavior: "followUp",
        fingerprint: `f${i}`,
        resetSafetyEpoch: false,
      },
    }).state;
  }
  assert.equal(state.pendingNonGoalInputs.length, 20);
  assert.equal(state.pendingNonGoalInputs[0].fingerprint, "f1");
});

test("cancelled marker consumption requires the matching marker and owned prompt suffix", () => {
  const state = empty({
    cancelledGoalPromptMarkers: new Map([["g", "owned goal"]]),
    cancelledContinuationMarkers: new Map([["c", "owned continuation"]]),
  });
  assert.equal(step(state, { type: "consume_cancelled_goal", prompt: "plain" }).reason, "absent");
  assert.equal(
    step(state, { type: "consume_cancelled_goal", prompt: goalPrompt("missing") }).reason,
    "mismatch",
  );
  assert.equal(
    step(state, { type: "consume_cancelled_goal", prompt: goalPrompt("g") }).reason,
    "mismatch",
  );
  assert.equal(
    step(state, { type: "consume_cancelled_goal", prompt: `prefix ${goalPrompt("g")} suffix` })
      .accepted,
    false,
  );
  assert.equal(
    step(state, { type: "consume_cancelled_goal", prompt: `owned goal ${goalPrompt("g")}` })
      .accepted,
    false,
  );
  assert.equal(
    step(state, { type: "consume_cancelled_goal", prompt: `${goalPrompt("g")}\nowned goal` })
      .accepted,
    true,
  );
  assert.equal(
    step(state, { type: "consume_cancelled_continuation", prompt: continuationPrompt("c") }).reason,
    "mismatch",
  );
  const owned = "owned continuation";
  const continuation = continuationPrompt("c");
  const withOwned = empty({ cancelledContinuationMarkers: new Map([["c", owned]]) });
  assert.equal(
    step(withOwned, { type: "consume_cancelled_continuation", prompt: `${continuation}\n${owned}` })
      .accepted,
    true,
  );
  assert.equal(
    step(withOwned, {
      type: "consume_cancelled_continuation",
      prompt: `${continuation}\n${owned} altered`,
    }).accepted,
    false,
  );
});

test("boundary recognizes pending, claimed, delivered, and changed suffix evidence", () => {
  const pending = {
    goalId: "goal-1",
    activationId: "activation-1",
    resetSafetyEpoch: false,
    fingerprint: "fp",
    prompt: "owned prompt",
  };
  const cases: [State, string, string, boolean][] = [
    [
      empty({ pendingGoalPromptMarkers: new Map([["g", pending]]) }),
      `${goalPrompt("g")}\nowned prompt`,
      "fp",
      true,
    ],
    [
      empty({ pendingGoalPromptMarkers: new Map([["g", pending]]) }),
      `${goalPrompt("g")}\nowned prompt altered`,
      "fp",
      false,
    ],
    [empty({ claimedGoalPromptMarkers: new Map([["g", "fp"]]) }), goalPrompt("g"), "fp", true],
    [
      empty({ continuationDelivery: ticket({ marker: "c", prompt: continuationPrompt("c") }) }),
      `${continuationPrompt("c")}\n${continuationPrompt("c")}`,
      "fp",
      true,
    ],
    [
      empty({ continuationDelivery: ticket({ marker: "c", prompt: continuationPrompt("c") }) }),
      `${continuationPrompt("c")} altered`,
      "fp",
      false,
    ],
    [
      empty({ claimedContinuationMarkers: new Map([["c", "fp"]]) }),
      continuationPrompt("c"),
      "fp",
      true,
    ],
    [
      empty({
        pendingGoalPromptMarkers: new Map([["g", pending]]),
        continuationDelivery: ticket({ marker: "c", prompt: continuationPrompt("c") }),
      }),
      `${goalPrompt("g")} altered ${continuationPrompt("c")}`,
      "fp",
      true,
    ],
    [empty(), "plain prompt", "fp", false],
  ];
  for (const [state, prompt, fingerprint, accepted] of cases) {
    const result = step(state, { type: "boundary", prompt, fingerprint });
    assert.equal(result.accepted, accepted);
    if (!accepted) {
      assert.equal(result.reason, prompt.includes("pi-goal-continuation:") ? "mismatch" : "absent");
    }
    assertDoesNotMutate(state, { type: "boundary", prompt, fingerprint });
  }
});

test("collision cancels the timer only when it cancels continuation ownership", () => {
  const intent = ticket({ marker: "goal-1:activation-1:2" });
  const continuation = continuationPrompt(intent.marker);
  const changedSuffix = `${continuation} altered`;
  const intentCollision = step(empty({ continuationIntent: intent }), {
    type: "collision",
    prompt: continuation,
    fingerprint: "fp",
  });
  assert.equal(intentCollision.cancelTimer, true);
  assert.equal(intentCollision.state.continuationIntent, undefined);

  const delivery = ticket({ marker: intent.marker, prompt: continuation });
  const deliveryCollision = step(empty({ continuationDelivery: delivery }), {
    type: "collision",
    prompt: changedSuffix,
    fingerprint: "fp",
  });
  assert.equal(deliveryCollision.cancelTimer, true);
  assert.equal(deliveryCollision.state.continuationDelivery, undefined);

  const goalOnly = step(
    empty({
      pendingGoalPromptMarkers: new Map([
        [
          "g",
          {
            goalId: "goal-1",
            resetSafetyEpoch: false,
            fingerprint: "original",
            prompt: "owned goal",
          },
        ],
      ]),
    }),
    { type: "collision", prompt: goalPrompt("g"), fingerprint: "different" },
  );
  assert.equal(goalOnly.cancelTimer, false);

  const noMarker = step(empty(), {
    type: "collision",
    prompt: "ordinary input",
    fingerprint: "fp",
  });
  assert.equal(noMarker.cancelTimer, false);
  const goalMarkerWithoutPending = step(empty(), {
    type: "collision",
    prompt: goalPrompt("untracked"),
    fingerprint: "fp",
  });
  assert.equal(goalMarkerWithoutPending.cancelTimer, false);
  assert.equal(goalMarkerWithoutPending.accepted, true);

  const matchingSuffix = step(empty({ continuationDelivery: delivery }), {
    type: "collision",
    prompt: continuation,
    fingerprint: "fp",
  });
  assert.equal(matchingSuffix.cancelTimer, false);
  assert.equal(matchingSuffix.state.continuationDelivery?.marker, intent.marker);
});

test("collision revokes conflicting goal claims and continuation ownership", () => {
  const pending = {
    goalId: "goal-1",
    activationId: "activation-1",
    resetSafetyEpoch: false,
    fingerprint: "fp",
    prompt: "owned",
  };
  const state = empty({
    pendingGoalPromptMarkers: new Map([["g", pending]]),
    claimedGoalPromptMarkers: new Map([["g", "claim"]]),
    continuationIntent: ticket({ marker: "c" }),
    claimedContinuationMarkers: new Map([["c", "claim"]]),
  });
  const result = step(state, {
    type: "collision",
    prompt: `${goalPrompt("g")} ${continuationPrompt("c")}`,
    fingerprint: "different",
  });
  assert.equal(result.accepted, true);
  assert.equal(result.state.pendingGoalPromptMarkers.has("g"), false);
  assert.equal(result.state.cancelledGoalPromptMarkers.has("g"), true);
  assert.equal(result.state.claimedGoalPromptMarkers.has("g"), false);
  assert.equal(result.state.continuationIntent, undefined);
  assert.equal(result.state.claimedContinuationMarkers.has("c"), false);
  assert.equal(state.pendingGoalPromptMarkers.has("g"), true);
  const unchanged = step(empty({ pendingGoalPromptMarkers: new Map([["g", pending]]) }), {
    type: "collision",
    prompt: goalPrompt("g"),
    fingerprint: "fp",
  });
  assert.equal(unchanged.state.pendingGoalPromptMarkers.has("g"), true);
});

test("goal events validate marker, suffix, activation, and active status", () => {
  const pending = {
    goalId: "goal-1",
    activationId: "activation-1",
    resetSafetyEpoch: false,
    fingerprint: "fp",
    prompt: "goal text",
  };
  const state = empty({ pendingGoalPromptMarkers: new Map([["g", pending]]) });
  assert.equal(
    step(state, { type: "stale_goal", prompt: "plain", fingerprint: "fp" }).reason,
    "absent",
  );
  assert.equal(
    step(state, { type: "claim_goal", prompt: goalPrompt("missing"), fingerprint: "fp" }).reason,
    "mismatch",
  );
  assert.equal(
    step(state, { type: "claim_goal", prompt: `${goalPrompt("g")} changed`, fingerprint: "fp" })
      .reason,
    "mismatch",
  );
  assert.equal(
    step(state, { type: "claim_goal", prompt: goalPrompt("g"), fingerprint: "fp" }).reason,
    "mismatch",
  );
  assert.equal(
    step(state, { type: "stale_goal", prompt: goalPrompt("g") + "\ngoal text", fingerprint: "fp" })
      .reason,
    "stale",
  );
  const otherActivation = empty({
    activeGoal: goal({ activationId: "other" }),
    pendingGoalPromptMarkers: new Map([["g", pending]]),
  });
  assert.equal(
    step(otherActivation, {
      type: "claim_goal",
      prompt: goalPrompt("g") + "\ngoal text",
      fingerprint: "fp",
    }).reason,
    "stale",
  );
  const claimed = step(state, {
    type: "claim_goal",
    prompt: `${goalPrompt("g")}\ngoal text`,
    fingerprint: "fp",
  });
  assert.equal(claimed.value, pending);
  assert.equal(claimed.state.pendingGoalPromptMarkers.has("g"), false);
  assert.equal(claimed.state.claimedGoalPromptMarkers.get("g"), "fp");
  const repeatedClaim = step(state, {
    type: "claim_goal",
    prompt: `${goalPrompt("g")}\ngoal text`,
    fingerprint: "fp",
  });
  assert.equal(repeatedClaim.accepted, true);
  assert.equal(repeatedClaim.state.pendingGoalPromptMarkers.has("g"), false);
});

test("start validates activation and claims delivered or previously owned prompts", () => {
  const delivered = empty({ continuationDelivery: ticket() });
  const started = step(delivered, { type: "start", prompt: ticket().prompt, fingerprint: "fp" });
  assert.equal(started.accepted, true);
  assert.equal(started.value, "goal-1");
  assert.equal(started.state.continuationDelivery, undefined);
  assert.equal(started.state.claimedContinuationMarkers.get(ticket().marker), "fp");
  assert.equal(delivered.continuationDelivery?.marker, ticket().marker);
  assert.equal(
    step(empty(), { type: "start", prompt: continuationPrompt("goal-1:old:1"), fingerprint: "fp" })
      .reason,
    "stale",
  );
  assert.equal(
    step(empty(), { type: "start", prompt: "plain", fingerprint: "fp" }).reason,
    "absent",
  );
  const claimedState = empty({ claimedContinuationMarkers: new Map([[ticket().marker, "fp"]]) });
  assert.equal(
    step(claimedState, { type: "start", prompt: ticket().prompt, fingerprint: "fp" }).accepted,
    true,
  );
  const cancelledState = empty({
    cancelledContinuationMarkers: new Map([[ticket().marker, ticket().prompt]]),
  });
  assert.equal(
    step(cancelledState, { type: "start", prompt: ticket().prompt, fingerprint: "other" }).accepted,
    true,
  );
  const changed = step(empty({ continuationDelivery: ticket() }), {
    type: "start",
    prompt: `${continuationPrompt(ticket().marker)} altered`,
    fingerprint: "fp",
  });
  assert.equal(changed.reason, "mismatch");
  assert.equal(changed.state.continuationDelivery, undefined);
  assert.equal(changed.state.cancelledContinuationMarkers.has(ticket().marker), true);

  const absentWithDelivery = step(empty({ continuationDelivery: ticket() }), {
    type: "start",
    prompt: "ordinary prompt",
    fingerprint: "fp",
  });
  assert.equal(absentWithDelivery.reason, "absent");
  assert.equal(absentWithDelivery.state.continuationDelivery, undefined);
  assert.equal(absentWithDelivery.state.cancelledContinuationMarkers.has(ticket().marker), true);

  const changedCancelled = step(
    empty({ cancelledContinuationMarkers: new Map([[ticket().marker, ticket().prompt]]) }),
    {
      type: "start",
      prompt: `${continuationPrompt(ticket().marker)} altered`,
      fingerprint: "other",
    },
  );
  assert.equal(changedCancelled.reason, "mismatch");
});

test("manual input prefers steer, falls back on delivery, and starts follow-up", () => {
  const steer = { behavior: "steer" as const, fingerprint: "s", resetSafetyEpoch: false };
  const follow = { behavior: "followUp" as const, fingerprint: "f", resetSafetyEpoch: false };
  const state = empty({ pendingNonGoalInputs: [follow, steer] });
  const sameFingerprint = empty({
    pendingNonGoalInputs: [follow, { ...steer, fingerprint: "f" }],
  });
  const preferred = step(sameFingerprint, {
    type: "consume_manual",
    fingerprint: "f",
    allowDeliveryFallback: false,
  });
  assert.equal((preferred.value as typeof steer).behavior, "steer");
  assert.deepEqual(
    step(state, { type: "consume_manual", fingerprint: "f", allowDeliveryFallback: false }).value,
    follow,
  );
  assert.deepEqual(
    step(state, { type: "consume_manual", fingerprint: "f", allowDeliveryFallback: true }).value,
    follow,
  );
  assert.deepEqual(
    step(state, { type: "consume_manual", fingerprint: "missing", allowDeliveryFallback: true })
      .value,
    steer,
  );
  assert.equal(
    step(state, { type: "consume_manual", fingerprint: "missing", allowDeliveryFallback: false })
      .reason,
    "absent",
  );
  assert.equal(
    step(empty({ pendingNonGoalInputs: [steer, follow] }), { type: "start_manual_followup" })
      .reason,
    "steer_pending",
  );
  const followup = step(empty({ pendingNonGoalInputs: [follow] }), {
    type: "start_manual_followup",
  });
  assert.deepEqual(followup.value, follow);
  assert.deepEqual(followup.state.pendingNonGoalInputs, []);
  assert.equal(step(empty(), { type: "start_manual_followup" }).reason, "absent");
  assert.deepEqual(state.pendingNonGoalInputs, [follow, steer]);
});

test("every rejection returns a fresh state without mutating its input", () => {
  const rejected: [State, Event, string][] = [
    [empty(), { type: "request", ticket: ticket(), ownsWorkflow: false }, "unowned"],
    [
      empty({ activeGoal: goal({ waiting: { until: 1 } as ActiveGoal["waiting"] }) }),
      { type: "request", ticket: ticket(), ownsWorkflow: true },
      "waiting",
    ],
    [
      empty({ continuationIntent: ticket() }),
      { type: "request", ticket: ticket(), ownsWorkflow: true },
      "duplicate",
    ],
    [
      empty(),
      {
        type: "dispatch",
        ownsWorkflow: true,
        quitting: true,
        idle: true,
        pendingMessages: false,
        toolsAvailable: true,
        limited: false,
      },
      "quitting",
    ],
    [
      empty(),
      {
        type: "dispatch",
        ownsWorkflow: true,
        quitting: false,
        idle: true,
        pendingMessages: false,
        toolsAvailable: true,
        limited: false,
      },
      "absent",
    ],
    [
      empty({ continuationIntent: ticket(), activeGoal: undefined }),
      {
        type: "dispatch",
        ownsWorkflow: true,
        quitting: false,
        idle: true,
        pendingMessages: false,
        toolsAvailable: true,
        limited: false,
      },
      "stale",
    ],
    [
      empty({ continuationIntent: ticket() }),
      {
        type: "dispatch",
        ownsWorkflow: true,
        quitting: false,
        idle: true,
        pendingMessages: false,
        toolsAvailable: false,
        limited: false,
      },
      "tools_unavailable",
    ],
    [
      empty({ continuationIntent: ticket() }),
      {
        type: "dispatch",
        ownsWorkflow: true,
        quitting: false,
        idle: true,
        pendingMessages: false,
        toolsAvailable: true,
        limited: true,
      },
      "limited",
    ],
    [
      empty({ continuationIntent: ticket() }),
      {
        type: "dispatch",
        ownsWorkflow: true,
        quitting: false,
        idle: false,
        pendingMessages: false,
        toolsAvailable: true,
        limited: false,
      },
      "busy",
    ],
    [
      empty({ activeGoal: goal({ activationId: "old" }) }),
      { type: "send_failed", ticket: ticket() },
      "stale",
    ],
    [empty(), { type: "consume_cancelled_goal", prompt: "none" }, "absent"],
    [
      empty(),
      { type: "consume_cancelled_continuation", prompt: continuationPrompt("x") },
      "mismatch",
    ],
    [empty(), { type: "boundary", prompt: "none", fingerprint: "fp" }, "absent"],
    [empty(), { type: "boundary", prompt: goalPrompt("x"), fingerprint: "fp" }, "absent"],
    [empty(), { type: "stale_goal", prompt: "none", fingerprint: "fp" }, "absent"],
    [empty(), { type: "stale_goal", prompt: goalPrompt("x"), fingerprint: "fp" }, "mismatch"],
    [empty(), { type: "claim_goal", prompt: goalPrompt("x"), fingerprint: "fp" }, "mismatch"],
    [empty(), { type: "start", prompt: "none", fingerprint: "fp" }, "absent"],
    [
      empty(),
      {
        type: "start",
        prompt: "plain text <!-- pi-goal-continuation:goal-1:activation-1:2 -->",
        fingerprint: "fp",
      },
      "mismatch",
    ],
    [
      empty(),
      { type: "consume_manual", fingerprint: "none", allowDeliveryFallback: false },
      "absent",
    ],
    [
      empty({
        pendingNonGoalInputs: [{ behavior: "steer", fingerprint: "s", resetSafetyEpoch: false }],
      }),
      { type: "start_manual_followup" },
      "steer_pending",
    ],
    [empty(), { type: "start_manual_followup" }, "absent"],
  ];
  for (const [state, event, reason] of rejected) {
    const result = step(state, event);
    assert.equal(result.accepted, false, event.type);
    assert.equal(result.reason, reason, event.type);
    assert.notEqual(result.state, state, event.type);
    assertDoesNotMutate(state, event);
  }
});
