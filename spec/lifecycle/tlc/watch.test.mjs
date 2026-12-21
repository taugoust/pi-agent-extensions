import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function scenarios(file, main, count) {
  return new Promise((resolveTest, reject) => {
    const child = spawn(
      "quint",
      ["test", `tlc/${file}.qnt`, "--main", main, "--backend", "rust", "--max-samples", "1"],
      { cwd: root },
    );
    let output = "";
    child.stdout.on("data", (data) => {
      output += data;
    });
    child.stderr.on("data", (data) => {
      output += data;
    });
    // Quint takes 7 to 17 s to start each run alone. Three run at once, and 30 s killed them on
    // a busy builder. The limit only guards against a hang.
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 180_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      try {
        assert.equal(status, 0, `${file}\n${output}`);
        assert.ok(output.includes(`${count} passing`), output);
        resolveTest();
      } catch (error) {
        reject(error);
      }
    });
  });
}

test("guarded terminal seed and Root and Goal watch settlement preserve unread data", async () => {
  await Promise.all([
    scenarios("seed-witness", "seed_witness", 1),
    scenarios("root-watch-scenarios", "root_watch_scenarios", 3),
    scenarios("goal-watch-scenarios", "goal_watch_scenarios", 4),
  ]);
});
