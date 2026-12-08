import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureFileTail, rootFixtureDiagnostics } from "./tui-root-diagnostics.ts";

test("root diagnostics retain bounded evidence without control secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "root-diagnostics-"));
  try {
    const worker = join(root, "state", "workers", "one");
    const groups = join(root, "state", "groups");
    await mkdir(worker, { recursive: true });
    await mkdir(groups, { recursive: true });
    await writeFile(join(root, "parent-session.jsonl"), "root fixture\n");
    await writeFile(
      join(groups, "group.json"),
      JSON.stringify({
        children: [{ operatorCapability: "secret-capability", state: "launching" }],
      }),
    );
    await writeFile(
      join(worker, "state.json"),
      JSON.stringify({
        phase: "ready",
        receipts: { "model:initial:child": { response: { receipt: "queued" } } },
      }),
    );
    await writeFile(
      join(worker, "session.jsonl"),
      Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n"),
    );
    const tail = await fixtureFileTail(join(worker, "session.jsonl"));
    assert.equal(tail.split("\n").length, 50);
    assert.equal(tail.split("\n")[0], "line50");
    const diagnostics = await rootFixtureDiagnostics(root);
    assert.ok(diagnostics.includes('"receipt":"queued"'));
    assert.ok(diagnostics.includes('"phase":"ready"'));
    assert.ok(diagnostics.includes("root fixture"));
    assert.equal(diagnostics.includes("secret-capability"), false);
    assert.ok(Buffer.byteLength(diagnostics) < 80_000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
