// Schema-only farm contract: real packaged Nix output through real TS consumers.
// nix-config runs this file in its pi-auto-goal-resource-contract and
// pi-auto-goal-resource-go-cli-compat checks.
// This never starts a creator/model/service or authorizes cleanup/Forget.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [sourceArg, sdkArg, worker, manifestPath, outputPath] = process.argv.slice(2);
assert.ok(sourceArg && sdkArg && worker && manifestPath && outputPath);
const source = resolve(sourceArg);
const sdk = realpathSync(sdkArg);
const { createJiti } = await import(pathToFileURL(join(sdk, "node_modules/jiti/lib/jiti.mjs")));
globalThis.fetch = () => {
  throw Error("Network forbidden in diagnostic contract gate");
};
const jiti = createJiti(import.meta.url, {
  alias: {
    typebox: join(sdk, "node_modules/typebox/build/index.mjs"),
    "@earendil-works/pi-coding-agent": join(sdk, "dist/index.js"),
    "@earendil-works/pi-ai": join(sdk, "node_modules/@earendil-works/pi-ai/dist/index.js"),
    "@earendil-works/pi-tui": join(sdk, "node_modules/@earendil-works/pi-tui/dist/index.js"),
  },
});
const {
  bindPiAutoResourceReport,
  readPiAutoClearSnapshot,
  runPiAutoResourceReport,
  runPiAutoResourceRecordInspect,
} = await jiti.import(join(source, "subagent/pi-auto-goal-clear.ts"));
const { TuiNativeManager } = await jiti.import(join(source, "subagent/tui-native.ts"));
const launcherPath = join(dirname(manifestPath), "manifest.json");
const recordPath = join(dirname(manifestPath), "pi-auto-goal-resources.json");
const manifest = readPiAutoClearSnapshot(manifestPath);
const launcher = readPiAutoClearSnapshot(launcherPath);
const record = readPiAutoClearSnapshot(recordPath);
const manifestDocument = JSON.parse(manifest.bytes.toString("utf8"));
const launcherDocument = JSON.parse(launcher.bytes.toString("utf8"));
const recordDocument = JSON.parse(record.bytes.toString("utf8"));
const state = launcherDocument.piAutoGoal.stateDirectory;
const report = await runPiAutoResourceReport(worker, manifestPath, state);
const inspected = await runPiAutoResourceRecordInspect(
  worker,
  manifestPath,
  recordDocument.session_id,
  state,
);
const expected = {
  record: { path: recordPath, ...record },
  inspected,
  sessionId: recordDocument.session_id,
  manifest: { path: manifestPath, ...manifest, document: manifestDocument },
  launcher: { path: launcherPath, ...launcher, document: launcherDocument },
  worker: { path: worker, sha256: createHash("sha256").update(readFileSync(worker)).digest("hex") },
  bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
  uid: process.getuid(),
  entryId: recordDocument.entry_id,
  identity: recordDocument.identity,
};
assert.deepEqual(bindPiAutoResourceReport(report, expected), report.entries);
assert.ok(report.entries.every((row) => Object.hasOwn(row, "evidence")));
// Only the owner/retained launch locator is fixture scaffolding. Neither actual
// report/inspect runner is replaced: the real manager executes the Nix adapter.
const manager = Object.create(TuiNativeManager.prototype);
manager.lifecycleContext = () => true;
manager.goalManifest = () => ({ m: launcherDocument });
manager.piAuto.piAutoGoalState = () => ({ manifest: manifestDocument });
const view = await manager.piAuto.humanForgetReport(
  launcherDocument.ownerSessionId,
  { backend: "pi-auto" },
  recordDocument.entry_id,
);
assert.equal(view.state, "readable", JSON.stringify(view));
assert.equal(view.entries.length, report.entries.length);
assert.deepEqual(
  view.entries.map(({ sequence, kind, key, resource }) => ({ sequence, kind, key, resource })),
  report.entries.map(({ sequence, kind, key, resource }) => ({ sequence, kind, key, resource })),
);
assert.deepEqual(view.cleanupCommands, []);
assert.equal(view.recordSha256, report.record.sha256);
for (const mutate of [
  (value) => value.entries.pop(),
  (value) => value.entries.push(value.entries[0]),
  (value) => {
    value.entries[0].resource = { mismatch: true };
  },
  (value) => {
    value.record.path += ".foreign";
  },
  (value) => {
    value.scope.owner_uid += 1;
  },
]) {
  const changed = structuredClone(report);
  mutate(changed);
  assert.throws(() => bindPiAutoResourceReport(changed, expected));
}
assert.equal(readPiAutoClearSnapshot(recordPath).sha256, record.sha256);
const bundle = {
  provenance: "Farm Nix adapter schema fixture; mock Go, not physical absence proof",
  report,
  inspected,
  expected: {
    ...expected,
    record: { ...expected.record, bytes: record.bytes.toString("base64") },
    manifest: { ...expected.manifest, bytes: manifest.bytes.toString("base64") },
    launcher: { ...expected.launcher, bytes: launcher.bytes.toString("base64") },
  },
};
writeFileSync(outputPath, JSON.stringify(bundle, null, 2) + "\n", { mode: 0o600 });
console.log("real Nix output passed TS binder+manager; opaque evidence retained");
