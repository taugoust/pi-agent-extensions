import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SystemdBackend } from "./systemd.js";

const root = await mkdtemp(join(tmpdir(), "systemd-backend-"));
const calls = [];
let active = "active";
try {
  const jobDir = join(root, "job");
  await mkdir(jobDir);
  await writeFile(join(jobDir, "output.log"), "observable output\n");
  const backend = new SystemdBackend(
    { socketPath: join(root, "tmux.sock"), tmuxConfigPath: join(root, "tmux.conf") },
    "tmux",
    process.execPath,
    "/runner.mjs",
    async (file, args) => {
      calls.push({ file, args });
      if (file === "tmux") return { stdout: "%123\n", stderr: "", code: 0 };
      if (file === "systemctl" && args.some((arg) => arg.includes("ActiveState")))
        return { stdout: active, stderr: "", code: 0 };
      if (file === "systemctl" && args.includes("Result"))
        return { stdout: "success", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    },
  );
  const launch = await backend.launch("job-0123456789abcdef01234567", root, jobDir, "/bin/sh", {
    infrastructure: true,
  });
  assert.ok(calls[0].args.includes("--unit"));
  assert.ok(calls.some(({ file, args }) => file === "tmux" && args.includes("new-session")));
  assert.deepEqual(await backend.paneState("id", launch), { exists: true, dead: false });
  assert.equal(await backend.capture("id", launch), "observable output\n");
  await backend.signal("id", launch, "SIGTERM");
  await backend.kill("id", launch);
  assert.ok(calls.some(({ file, args }) => file === "systemctl" && args.includes("stop")));
  active = "inactive";
  assert.deepEqual(await backend.paneState("id", launch), { exists: true, dead: true });
  await backend.reap("id", launch);
  assert.ok(calls.some(({ file, args }) => file === "systemctl" && args.includes("reset-failed")));
  assert.match(backend.attachCommand(launch), /tail -F/);
} finally {
  await rm(root, { recursive: true, force: true });
}
