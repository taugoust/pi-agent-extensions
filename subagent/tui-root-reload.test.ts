import assert from "node:assert/strict";
import { test } from "node:test";
import { reloadRoot, RootReloadError } from "./tui-root-reload.ts";
import type { ReloadIO, ReloadEvent, ReloadRequest } from "./tui-root-reload.ts";
import { captureRootPane } from "./tui-root-wait.ts";
import type { RootPaneStatus } from "./tui-root-wait.ts";

const priorEpoch = JSON.stringify({ pid: 123, session: "root", id: "old" });
const nextEpoch = JSON.stringify({ pid: 123, session: "root", id: "new" });
const completed = "Reloaded keybindings, extensions, skills, prompts, themes, and context files";

type Scenario = (fixture: ReturnType<typeof reloadFixture>) => void;

function reloadFixture() {
  const files = new Map([["result.epoch", priorEpoch]]);
  const sent: string[] = [];
  let pane = "";
  let clock = 0;
  let onReady: Scenario = () => {};
  let onReload: Scenario = () => {};
  const fixture = {
    files,
    sent,
    paneStatus: { dead: false } as RootPaneStatus,
    paneChecks: 0,
    get request(): ReloadRequest {
      return JSON.parse(files.get("result.reload-request")!);
    },
    render(text: string) {
      pane = text;
    },
    event(phase: ReloadEvent["phase"], epoch = priorEpoch, overrides = {}) {
      const event = { ...fixture.request, phase, epoch, ...overrides };
      const path = "result.reload-events";
      files.set(path, (files.get(path) ?? "") + JSON.stringify(event) + "\n");
    },
    ready() {
      fixture.event("ready");
      fixture.render(`ROOT_RELOAD_READY_${fixture.request.nonce}`);
    },
    complete() {
      fixture.event("shutdown");
      files.set("result.epoch", nextEpoch);
      fixture.event("start", nextEpoch);
      fixture.render(completed);
    },
    configure(ready: Scenario, reload: Scenario) {
      onReady = ready;
      onReload = reload;
    },
    io: {
      async send(text) {
        sent.push(text);
        if (text.startsWith("/tui-root-reload-ready ")) onReady(fixture);
        else if (text === "/reload") onReload(fixture);
        else assert.fail(`Unexpected command ${text}`);
      },
      async capture() {
        return captureRootPane({
          description: "parent reload to complete",
          readPaneStatus: async () => {
            fixture.paneChecks++;
            return fixture.paneStatus;
          },
          capturePane: async () => pane,
        });
      },
      async read(path) {
        if (files.has(path)) return files.get(path)!;
        throw Object.assign(new Error("Missing fixture file"), { code: "ENOENT" });
      },
      async write(path, value) {
        files.set(path, value);
      },
      now: () => clock,
      async pause() {
        clock += 100;
      },
    } satisfies ReloadIO,
    run() {
      return reloadRoot("result", priorEpoch, fixture.io, fixture.io);
    },
  };
  return fixture;
}

async function failure(fixture: ReturnType<typeof reloadFixture>) {
  try {
    await fixture.run();
  } catch (error) {
    assert.ok(error instanceof RootReloadError);
    return error;
  }
  assert.fail("Reload incorrectly succeeded");
}

const ready: Scenario = (fixture) => fixture.ready();

for (const stage of ["readiness", "acceptance", "replacement", "completion"]) {
  test(`pane death interrupts root reload during ${stage} on its first observation`, async () => {
    const fixture = reloadFixture();
    fixture.configure(stage === "readiness" ? () => {} : ready, (fixture) => {
      if (stage === "replacement" || stage === "completion") fixture.event("shutdown");
      if (stage === "completion") {
        fixture.files.set("result.epoch", nextEpoch);
        fixture.event("start", nextEpoch);
      }
    });
    const pause = fixture.io.pause;
    fixture.io.pause = async () => {
      await pause();
      if (fixture.io.now() === 200) {
        fixture.paneStatus = { dead: true, exitStatus: "139", exitSignal: "SEGV" };
        fixture.render("deterministic root crash diagnostic");
      }
    };
    await assert.rejects(fixture.run(), (error: Error) => {
      assert.ok(!(error instanceof RootReloadError));
      assert.match(error.message, /139/);
      assert.match(error.message, /SEGV/);
      assert.ok(error.message.includes("deterministic root crash diagnostic"));
      return true;
    });
    assert.equal(fixture.io.now(), 200);
    assert.equal(fixture.paneChecks, stage === "readiness" ? 3 : 4);
    assert.equal(
      fixture.sent.filter((text) => text === "/reload").length,
      stage === "readiness" ? 0 : 1,
    );
  });
}

test("root reload sends one builtin command after journal and rendered readiness", async () => {
  const fixture = reloadFixture();
  fixture.configure(ready, (fixture) => fixture.complete());
  await fixture.run();
  assert.deepEqual(fixture.sent, [`/tui-root-reload-ready ${fixture.request.nonce}`, "/reload"]);
});

for (const observed of ["journal only", "render only", "neither"]) {
  test(`root reload does not submit without readiness ${observed}`, async () => {
    const fixture = reloadFixture();
    fixture.configure(
      (fixture) => {
        if (observed === "journal only") fixture.event("ready");
        if (observed === "render only")
          fixture.render(`ROOT_RELOAD_READY_${fixture.request.nonce}`);
      },
      (fixture) => fixture.complete(),
    );
    const error = await failure(fixture);
    assert.equal(fixture.sent.length, 1);
    assert.equal((error.evidence as any).phase, "awaiting readiness");
  });
}

for (const [phase, text] of [
  ["refused while compacting", "Wait for compaction to finish before reloading."],
  ["failed", "Reload failed: deterministic failure"],
]) {
  test(`root reload stops immediately when ${phase}`, async () => {
    const fixture = reloadFixture();
    fixture.configure(ready, (fixture) => fixture.render(text));
    const error = await failure(fixture);
    assert.equal(error.phase, phase);
    assert.ok(fixture.io.now() < 30_000);
    assert.equal(fixture.sent.filter((text) => text === "/reload").length, 1);
    assert.equal(fixture.files.get("result.epoch"), priorEpoch);
  });
}

const streamingWarning = "Wait for the current response to finish before reloading.";

for (const stale of [streamingWarning, "Reload failed: prior request"]) {
  test(`stale pane evidence cannot reject a fresh completed reload ${stale}`, async () => {
    const fixture = reloadFixture();
    fixture.configure(
      (fixture) => {
        fixture.ready();
        fixture.render(`${stale}\nROOT_RELOAD_READY_${fixture.request.nonce}`);
      },
      () => {},
    );
    const pause = fixture.io.pause;
    fixture.io.pause = async () => {
      await pause();
      if (fixture.io.now() === 300) {
        fixture.complete();
        fixture.render(`${stale}\n${completed}`);
      }
    };
    await fixture.run();
    assert.equal(fixture.files.get("result.epoch"), nextEpoch);
    assert.equal(fixture.sent.filter((text) => text === "/reload").length, 1);
  });
}

test("a visibly appended repeated warning is a fresh refusal", async () => {
  const fixture = reloadFixture();
  let shown = `${streamingWarning}\nROOT_RELOAD_READY_PLACEHOLDER`;
  fixture.configure(
    (fixture) => {
      fixture.ready();
      shown = `${streamingWarning}\nROOT_RELOAD_READY_${fixture.request.nonce}`;
      fixture.render(shown);
    },
    (fixture) => {
      shown = `${shown}\n${streamingWarning}`;
      fixture.render(shown);
    },
  );
  const error = await failure(fixture);
  assert.equal(error.phase, "refused while streaming");
  assert.ok(fixture.io.now() < 30_000);
});

test("root reload tries again while a response is still streaming", async () => {
  const fixture = reloadFixture();
  let reloads = 0;
  fixture.configure(ready, (fixture) => {
    reloads += 1;
    if (reloads === 1) fixture.render(`ROOT_RELOAD_READY\n${streamingWarning}`);
    else fixture.complete();
  });
  await fixture.run();
  assert.equal(fixture.files.get("result.epoch"), nextEpoch);
  assert.equal(fixture.sent.filter((text) => text === "/reload").length, 2);
});

test("root reload stops once a response keeps streaming", async () => {
  const fixture = reloadFixture();
  let shown = "";
  fixture.configure(ready, (fixture) => {
    shown = `${shown}\n${streamingWarning}`;
    fixture.render(shown);
  });
  const error = await failure(fixture);
  assert.equal(error.phase, "refused while streaming");
  assert.ok(fixture.io.now() < 30_000);
  assert.equal(fixture.sent.filter((text) => text === "/reload").length, 4);
});

test("byte-identical old warning is not evidence that a command was refused again", async () => {
  const fixture = reloadFixture();
  fixture.configure(
    (fixture) => {
      fixture.ready();
      fixture.render(`${streamingWarning}\nROOT_RELOAD_READY_${fixture.request.nonce}`);
    },
    () => {},
  );
  const error = await failure(fixture);
  assert.equal(error.phase, "timed out");
  assert.equal((error.evidence as any).phase, "awaiting acceptance");
  assert.equal(fixture.io.now(), 30_000);
});

test("dropped reload reports lack of acceptance within the shared budget", async () => {
  const fixture = reloadFixture();
  fixture.configure(ready, () => {});
  const error = await failure(fixture);
  assert.equal((error.evidence as any).phase, "awaiting acceptance");
  assert.equal(fixture.io.now(), 30_000);
  assert.equal(fixture.sent.filter((text) => text === "/reload").length, 1);
});

test("readiness and reload share one deadline", async () => {
  const fixture = reloadFixture();
  fixture.configure(
    () => {},
    () => {},
  );
  const pause = fixture.io.pause;
  fixture.io.pause = async () => {
    await pause();
    if (fixture.io.now() === 29_900) fixture.ready();
  };
  const error = await failure(fixture);
  assert.equal((error.evidence as any).phase, "awaiting acceptance");
  assert.equal(fixture.io.now(), 30_000);
  assert.equal(fixture.sent.filter((text) => text === "/reload").length, 1);
});

for (const missing of ["shutdown", "start", "completion"]) {
  test(`epoch change does not replace ${missing} observation`, async () => {
    const fixture = reloadFixture();
    fixture.configure(ready, (fixture) => {
      if (missing !== "shutdown") fixture.event("shutdown");
      fixture.files.set("result.epoch", nextEpoch);
      if (missing !== "start") fixture.event("start", nextEpoch);
      if (missing !== "completion") fixture.render(completed);
    });
    await failure(fixture);
  });
}

for (const overrides of [
  { nonce: "stale" },
  { priorEpoch: "stale" },
  { pid: 999 },
  { session: "other" },
]) {
  test(`unrelated reload journal cannot claim success ${JSON.stringify(overrides)}`, async () => {
    const fixture = reloadFixture();
    fixture.configure(ready, (fixture) => {
      fixture.event("shutdown", priorEpoch, overrides);
      fixture.files.set("result.epoch", nextEpoch);
      fixture.event("start", nextEpoch, overrides);
      fixture.render(completed);
    });
    await failure(fixture);
  });
}
