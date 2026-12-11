import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  confirmHumanLegacyForget,
  consumeHumanForgetAuthorization,
  humanForgetChecklist,
  isHumanForgetResourceStatus,
  validHumanForgetResourceViews,
  type HumanForgetBinding,
  type HumanForgetReport,
} from "./human-goal-forget.ts";

const binding = (): HumanForgetBinding => ({
  owner: "parent",
  entryId: "legacy-goal",
  expectedRevision: 2,
  child: { childId: "child", attempt: 1 },
  pendingIntent: { requestId: "start-1", action: "goals.start", previousChild: null },
});
function fixture(answer: string | undefined = "FORGET legacy-goal") {
  const state = { owner: "parent", idle: true, current: true, inputs: 0 };
  const ctx = {
    hasUI: true,
    isIdle: () => state.idle,
    sessionManager: { getSessionId: () => state.owner },
    ui: {
      input: async () => {
        state.inputs++;
        return answer;
      },
    },
  } as unknown as ExtensionContext;
  const options = { delegatedChild: false, isCurrent: () => state.current };
  return { state, ctx, options };
}

test("legacy Forget requires an exact human UI confirmation, never a request boolean", async () => {
  const f = fixture();
  const b = binding();
  const grant = await confirmHumanLegacyForget(b, f.ctx, f.options);
  assert.ok(grant);
  assert.throws(() => consumeHumanForgetAuthorization(true, b), /confirmation is required/);
  assert.throws(() => consumeHumanForgetAuthorization({ confirmed: true }, b), /stale/);
  assert.throws(
    () => consumeHumanForgetAuthorization(JSON.parse(JSON.stringify(grant)), b),
    /stale/,
  );
  consumeHumanForgetAuthorization(grant, b);
  assert.throws(() => consumeHumanForgetAuthorization(grant, b), /already used/);
});

test("legacy Forget cancellation or wrong typed phrase creates no authorization", async () => {
  for (const answer of [undefined, "", "yes", "FORGET another-goal"]) {
    const f = fixture(answer);
    // Default parameters treat undefined as default; explicitly provide the cancellation reply.
    if (answer === undefined) f.ctx.ui.input = async () => undefined;
    assert.equal(await confirmHumanLegacyForget(binding(), f.ctx, f.options), null);
  }
});

test("legacy Forget denies coordinators, no UI, foreign owners and busy models", async () => {
  for (const kind of ["coordinator", "no-ui", "owner", "busy"]) {
    const f = fixture();
    if (kind === "coordinator") f.options.delegatedChild = true;
    if (kind === "no-ui") (f.ctx as any).hasUI = false;
    if (kind === "owner") f.state.owner = "other";
    if (kind === "busy") f.state.idle = false;
    await assert.rejects(confirmHumanLegacyForget(binding(), f.ctx, f.options), /owning human UI/);
    assert.equal(f.state.inputs, 0);
  }
});

test("legacy Forget rejects changed child, intent, revision, owner and context", async () => {
  for (const kind of ["child", "intent", "revision", "owner", "context"]) {
    const f = fixture();
    const b = binding();
    const grant = await confirmHumanLegacyForget(b, f.ctx, f.options);
    const changed = structuredClone(b);
    if (kind === "child") changed.child = { childId: "child", attempt: 2 };
    if (kind === "intent") changed.pendingIntent = { requestId: "another-start" };
    if (kind === "revision") changed.expectedRevision++;
    if (kind === "owner") changed.owner = "other";
    if (kind === "context") f.state.current = false;
    assert.throws(() => consumeHumanForgetAuthorization(grant, changed), /stale|mismatched/);
    assert.throws(() => consumeHumanForgetAuthorization(grant, b), /already used/);
  }
});

test("legacy Forget confirmation expires without granting cleanup or completion", async () => {
  let now = 100_000;
  const clock = mock.method(Date, "now", () => now);
  try {
    const f = fixture();
    const b = binding();
    const grant = await confirmHumanLegacyForget(b, f.ctx, f.options);
    now += 60_001;
    assert.throws(() => consumeHumanForgetAuthorization(grant, b), /stale/);
    const text = humanForgetChecklist(b.entryId);
    assert.match(text, /cannot prove cleanup/);
    assert.match(text, /helper lease\/service/);
    assert.match(text, /relay socket, VM and CID lease, volume/);
    assert.match(text, /does not stop or delete resources/);
    assert.match(text, /or complete the Goal/);
  } finally {
    clock.mock.restore();
  }
});

function resourceReport(): HumanForgetReport {
  return {
    state: "readable",
    recordPath: "/state/worker/pi-auto-goal-resources.json",
    recordSha256: "a".repeat(64),
    entries: [
      {
        sequence: 1,
        kind: "helper",
        key: "lease-exact",
        status: "present",
        resource: { lease_id: "lease-exact", unit_name: "exact-helper.service" },
      },
      {
        sequence: 2,
        kind: "volume",
        key: "volume-exact",
        status: "gone",
        resource: { volume_id: "volume-exact", volume_path: "/state/exact.qcow2" },
      },
      {
        sequence: 3,
        kind: "vm_launch",
        key: "vm-exact",
        status: "unknown",
        resource: { launch_nonce: "vm-exact", runtime_dir: "/state/exact-vm" },
      },
      {
        sequence: 4,
        kind: "created",
        key: "volume/volume-exact",
        resource: { kind: "volume", key: "volume-exact", exit_status: 0 },
        status: "recorded",
      },
    ],
    cleanupCommands: [
      "'/nix/store/pinned/bin/pi-auto-worker' --goal-repair '/state/manifest.json'",
    ],
  };
}

test("human Forget readable checklist shows exact resources and check states", () => {
  const text = humanForgetChecklist("goal", resourceReport());
  assert.match(text, /lease-exact: still present/);
  assert.match(text, /volume-exact: gone/);
  assert.match(text, /vm-exact: can't check/);
  assert.match(text, /exact-helper.service/);
  assert.match(text, /\/state\/exact.qcow2/);
  for (const state of ["missing", "corrupt", "unreadable"] as const) {
    const report: HumanForgetReport = { state, entries: [], cleanupCommands: [] };
    assert.match(humanForgetChecklist("goal", report), /This is a bug; report it/);
  }
});

test("unverified snapshot rows stay unknown and typed Forget remains metadata-only", async () => {
  const report: HumanForgetReport = {
    state: "unverified",
    recordPath: "/state/worker/pi-auto-goal-resources.json",
    entries: [],
    unverifiedRows: [
      { sequence: 1, kind: "helper", key: "lease-A", resource: { lease_id: "lease-B" } },
      { malformed: true, status: "gone" },
    ],
    cleanupCommands: [],
  };
  const text = humanForgetChecklist("goal", report);
  assert.match(text, /Unverified snapshot row: can't check/);
  assert.match(text, /Raw fields are not checked results/);
  assert.match(text, /lease-A/);
  assert.doesNotMatch(text, /lease-A: gone|lease-A: completion recorded/);
  const f = fixture();
  f.ctx.ui.select = async () => assert.fail("unverified rows must not offer cleanup");
  const b = binding();
  const grant = await confirmHumanLegacyForget(b, f.ctx, { ...f.options, report });
  assert.equal(f.state.inputs, 1);
  consumeHumanForgetAuthorization(grant, b);
  assert.throws(() => consumeHumanForgetAuthorization(grant, b), /already used/);
});

test("completion report states are metadata-only and retain the original inventory", () => {
  assert.deepEqual(
    ["recorded", "unknown", "gone", "present"].map((status) =>
      isHumanForgetResourceStatus("created", status),
    ),
    [true, true, false, false],
  );
  assert.equal(isHumanForgetResourceStatus("helper", "recorded"), false);
  const report = resourceReport();
  const completion = {
    sequence: 5,
    kind: "created",
    key: "helper/lease-exact",
    resource: { kind: "helper", key: "lease-exact", exit_status: 0 },
    status: "recorded" as const,
  };
  report.entries.push(completion);
  const text = humanForgetChecklist("goal", report);
  assert.ok(text.includes(JSON.stringify(completion.resource)));
  for (const resource of report.entries)
    assert.ok(text.includes(JSON.stringify(resource.resource)));
  assert.equal(report.entries[0]!.status, "present");
  assert.equal(report.entries[1]!.status, "gone");
  assert.equal(report.entries[2]!.status, "unknown");
  assert.equal(report.entries[3]!.status, "recorded");
  assert.equal(report.entries[4]!.status, "recorded");
});

test("diagnostic inventory rejects unknown kinds and invalid completion links", async () => {
  const changes = [
    (r: any) => {
      r.entries[0].kind = "unknown-kind";
      r.entries[0].status = "gone";
    },
    (r: any) => {
      r.entries[3].key = "volume/other";
      r.entries[3].resource.key = "other";
    },
    (r: any) => {
      r.entries[3].resource.kind = "created";
    },
    (r: any) => {
      r.entries[3].resource.extra = true;
    },
    (r: any) => {
      r.entries[3].resource.exit_status = "0";
    },
    (r: any) => {
      r.entries[3].resource.exit_status = 256;
    },
    (r: any) => {
      r.entries[3].status = "gone";
    },
    (r: any) => {
      r.entries[3].status = "present";
    },
    (r: any) => {
      r.entries[0].status = "recorded";
    },
    (r: any) => {
      r.entries[0].sequence = 2;
    },
    (r: any) => {
      r.entries[0].resource = {};
    },
    (r: any) => {
      r.entries[0].detail = 7;
    },
    (r: any) => {
      r.entries.pop();
    },
    (r: any) => {
      r.entries.push({ ...r.entries[3], sequence: 5 });
    },
    (r: any) => {
      r.entries.reverse();
      r.entries.forEach((item: any, index: number) => {
        item.sequence = index + 1;
      });
    },
  ];
  for (const change of changes) {
    const report = resourceReport();
    assert.equal(validHumanForgetResourceViews(report.entries), true);
    change(report);
    assert.equal(validHumanForgetResourceViews(report.entries), false);
    const f = fixture();
    f.ctx.ui.select = async () => assert.fail("invalid inventory reached UI selection");
    await assert.rejects(confirmHumanLegacyForget(binding(), f.ctx, { ...f.options, report }));
    assert.equal(f.state.inputs, 0);
  }
});

test("human Forget offers guarded cleanup first without changing records", async () => {
  const f = fixture();
  const report = resourceReport();
  let prepared: string[] | undefined;
  f.ctx.ui.select = async (_title, choices) => {
    assert.deepEqual(choices, ["Prepare guarded cleanup", "Forget Goal records only", "Cancel"]);
    return choices[0];
  };
  const grant = await confirmHumanLegacyForget(binding(), f.ctx, {
    ...f.options,
    report,
    prepareCleanup: (commands) => {
      prepared = commands;
    },
  });
  assert.equal(grant, null);
  assert.equal(f.state.inputs, 0);
  assert.deepEqual(prepared, report.cleanupCommands);
});

test("human Forget second option still requires typed one-use confirmation", async () => {
  const f = fixture();
  f.ctx.ui.select = async () => "Forget Goal records only";
  const b = binding();
  const grant = await confirmHumanLegacyForget(b, f.ctx, {
    ...f.options,
    report: resourceReport(),
  });
  assert.equal(f.state.inputs, 1);
  consumeHumanForgetAuthorization(grant, b);
  assert.throws(() => consumeHumanForgetAuthorization(grant, b), /already used/);
});
