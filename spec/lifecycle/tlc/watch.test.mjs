import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function scenarios(file, main) {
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
    child.on("error", reject);
    child.on("close", (status) => {
      try {
        assert.equal(status, 0, `${file}\n${output}`);
        resolveTest();
      } catch (error) {
        reject(error);
      }
    });
  });
}

test("guarded terminal seed and Root and Goal watch settlement preserve unread data", async () => {
  await Promise.all([
    scenarios("seed-witness", "seed_witness"),
    scenarios("root-watch-scenarios", "root_watch_scenarios"),
    scenarios("goal-watch-scenarios", "goal_watch_scenarios"),
  ]);
});
