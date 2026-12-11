import test from "node:test";
import assert from "node:assert/strict";
import { extractToolPresentation } from "./tool-presentation.ts";

test("saved Goal display brief survives the bounded presentation projection", () => {
  const presentation = extractToolPresentation("goal_manage", {
    details: {
      presentation: {
        version: 1,
        tool: "goal_manage",
        objective: "Short outcome",
        brief: "Expanded coordinator instructions",
      },
    },
  });
  assert.deepEqual(presentation?.result.details, {
    presentation: {
      version: 1,
      tool: "goal_manage",
      objective: "Short outcome",
      brief: "Expanded coordinator instructions",
    },
  });
});

test("guidance Paseo projection keeps only its readable display fields", () => {
  const presentation = extractToolPresentation("guidance", {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ownerRuntimeEpoch: "private-owner",
          workerEpoch: "private-worker",
          requestId: "private-request",
          prompt: "Which branch?",
        }),
      },
    ],
    details: {
      coordinatorGuidance: true,
      guidance_presentation: {
        operation: "list",
        records: [
          {
            worker: "Worker child-a1b2",
            status: "pending",
            question: "Which branch?",
            context: "Check compatibility.",
          },
        ],
      },
    },
  });

  assert.ok(presentation);
  assert.deepEqual(presentation.result.details, {
    coordinatorGuidance: true,
    guidance_presentation: {
      operation: "list",
      records: [
        {
          worker: "Worker child-a1b2",
          status: "pending",
          question: "Which branch?",
          context: "Check compatibility.",
        },
      ],
    },
  });
  for (const hidden of ["ownerRuntimeEpoch", "workerEpoch", "requestId"])
    assert.ok(!JSON.stringify(presentation.result.details).includes(hidden));
});
