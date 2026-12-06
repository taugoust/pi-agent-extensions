import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HeadlessForegroundManager } from "./headless-foreground.ts";
import { TuiNativeManager } from "./tui-native.ts";
import { atomicPrivateJson, readPrivateJson } from "./tui-worker-store.ts";
import { setLaunchRecord, type LaunchRecord } from "./launch-record.ts";

for (const headless of [false, true]) {
  test(`${headless ? "headless" : "TUI"} restores and saves launch records`, async () => {
    const root = mkdtempSync(join(tmpdir(), "launch-migration-"));
    const groupId = `subagent-job-${"a".repeat(24)}`;
    const groups = headless ? "headless-groups" : "groups";
    mkdirSync(join(root, groups), { mode: 0o700 });
    const records: Array<{ started: boolean; state: string; launch?: LaunchRecord }> = [
      { started: true, state: "running" },
      { started: false, state: "launching" },
      { started: false, state: "failed" },
      { started: false, state: "lost" },
      { started: true, state: "lost", launch: { rec: "started", confirmedBy: "parent-1" } },
    ];
    const group = {
      version: 1,
      id: groupId,
      owner: "parent",
      ownerToken: "parent-1",
      parentOwnerToken: "parent-1",
      background: true,
      children: records.map((record, index) => ({
        ...record,
        status: record.state === "launching" ? "pending" : record.state,
        launching: record.state === "launching",
        directory: join(root, "workers", String(index).repeat(24)),
        childId: `subagent-child-${String(index).repeat(24)}`,
        taskId: `subagent-task-${String(index).repeat(24)}`,
        attempt: 1,
        operatorCapability: "1".repeat(64),
        spec: { task: "retained task", cwd: root },
      })),
    };
    const path = join(root, groups, `${groupId}.json`);
    atomicPrivateJson(path, group);
    const manager: any = headless
      ? new HeadlessForegroundManager(
          root,
          () => "native",
          () => false,
        )
      : new TuiNativeManager(
          root,
          () => "native",
          () => false,
          16,
        );
    try {
      const restored = manager.groups.get(groupId);
      assert.ok(restored);
      const children = restored.children;
      assert.deepEqual(
        children.map((child: any) => child.started),
        [true, false, false, false, true],
      );
      assert.deepEqual(children[0].launch, { rec: "started", confirmedBy: "legacy" });
      assert.equal(children[1].launch.rec, "launching");
      assert.equal(children[1].launch.epoch, "parent-1");
      assert.ok(children[1].launch.deadline >= Date.now());
      for (const index of [2, 3]) {
        assert.deepEqual(children[index].launch, {
          rec: "failed",
          started: false,
          noEffect: false,
        });
      }
      assert.deepEqual(children[4].launch, records[4].launch);
      setLaunchRecord(children[1], { rec: "started", confirmedBy: "parent-2" });
      if (headless) manager.persist(restored);
      else manager.save(restored);
      const saved = readPrivateJson(path) as any;
      assert.equal(saved.children[1].started, true);
      assert.deepEqual(saved.children[1].launch, { rec: "started", confirmedBy: "parent-2" });
      assert.deepEqual(
        saved.children.map((child: any) => child.state),
        records.map((r) => r.state),
      );
    } finally {
      await manager.shutdown(false);
      rmSync(root, { recursive: true, force: true });
    }
  });
}
