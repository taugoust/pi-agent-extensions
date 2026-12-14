// An idle Pi must not re-send footer statuses or widgets that did not change.
// Pi re-renders the footer on every setStatus/setWidget call, and a render walks
// the session, so repeating an unchanged value from a timer pins a core on long
// sessions (#708). This loads every given extension, waits idle, and fails if any
// key receives the same value twice in a row.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [pi, seconds, ...extensions] = process.argv.slice(2);
assert.ok(pi && Number(seconds) > 0 && extensions.length, "usage: PI SECONDS EXTENSION...");
const home = await mkdtemp(join(tmpdir(), "pi-status-churn-"));
const child = spawn(
  pi,
  [
    "--offline",
    "--mode",
    "rpc",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    ...extensions.flatMap((path) => ["--extension", path]),
  ],
  {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_CACHE_HOME: join(home, "cache"),
      XDG_STATE_HOME: join(home, "state"),
      XDG_DATA_HOME: join(home, "data"),
      PI_CODING_AGENT_DIR: join(home, "agent"),
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
      ...(process.env.TMUX ? { TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE } : {}),
      TERM: "dumb",
    },
    stdio: ["pipe", "pipe", "pipe"],
  },
);
let exited = false;
const closed = new Promise((resolve) =>
  child.once("close", (code) => ((exited = true), resolve(code))),
);
let buffer = "",
  stderr = "";
const last = new Map();
const repeats = new Map();
const calls = new Map();
child.stderr.on("data", (data) => (stderr = (stderr + data).slice(-8192)));
child.stdout.on("data", (data) => {
  buffer += data;
  for (let newline; (newline = buffer.indexOf("\n")) !== -1; ) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    if (frame.type !== "extension_ui_request") continue;
    let key;
    if (frame.method === "setStatus") key = `status ${frame.statusKey}`;
    else if (frame.method === "setWidget") key = `widget ${frame.widgetKey}`;
    else continue;
    const value = JSON.stringify(frame.statusText ?? frame.widgetLines ?? frame.text ?? null);
    calls.set(key, (calls.get(key) ?? 0) + 1);
    if (last.has(key) && last.get(key) === value) repeats.set(key, (repeats.get(key) ?? 0) + 1);
    last.set(key, value);
  }
});
await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, Number(seconds) * 1000))]);
assert.ok(!exited, `Pi exited before the idle period ended\n${stderr}`);
child.kill("SIGTERM");
await closed;
const summary = [...calls].map(
  ([key, n]) => `${key}: ${n} calls, ${repeats.get(key) ?? 0} unchanged`,
);
console.log(summary.join("\n"));
assert.ok(calls.size > 0, `No status updates observed, so the check proves nothing\n${stderr}`);
const churning = [...repeats].map(([key, n]) => `${key} re-sent unchanged ${n} times`);
assert.deepEqual(
  churning,
  [],
  `Idle Pi re-renders the footer for unchanged values:\n${churning.join("\n")}`,
);
