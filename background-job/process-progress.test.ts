import assert from "node:assert/strict";
import { test } from "node:test";
import { processTreeProgress } from "./process-progress.ts";
import { stepProgress } from "./progress.ts";

function fixture() {
  const files = new Map<string, string>();
  const stats = (pid: number, cpu: number, birth: number) => {
    const fields = Array(30).fill("0");
    fields[0] = "S";
    fields[11] = String(cpu);
    fields[19] = String(birth);
    const stat = `${pid} (test child) ${fields.join(" ")}`;
    files.set(`/proc/${pid}/stat`, stat);
    files.set(`/proc/${pid}/task/${pid}/stat`, stat);
    files.set(`/proc/${pid}/task/${pid}/schedstat`, `${cpu * 10000000} 0 1`);
  };
  stats(1, 10, 100);
  stats(2, 20, 200);
  files.set("/proc/1/task/3/stat", files.get("/proc/1/stat")!);
  files.set("/proc/1/task/3/schedstat", "0 0 1");
  files.set("/proc/1/task/1/children", "");
  files.set("/proc/1/task/3/children", "2");
  files.set("/proc/2/task/2/children", "");
  const io = {
    read: async (path: string) => {
      if (!files.has(path)) throw new Error("subtree evidence unavailable");
      return files.get(path)!;
    },
    list: async (path: string) => (path === "/proc/1/task" ? ["1", "3"] : ["2"]),
    rate: async () => 100,
  };
  return { files, stats, io, root: { pid: 1, startToken: "linux-proc:100" } };
}

test("thread-descendant CPU progress clears a stable sleeping tree's stall", async () => {
  const f = fixture();
  const first = (await processTreeProgress(f.root, f.io))!;
  assert.equal(first.cpuUsec, 300000);
  const initial = stepProgress(undefined, { ...first, outputBytes: 0 }, 0, 100);
  assert.ok(stepProgress(initial, { ...first, outputBytes: 0 }, 100, 100).stall);
  f.stats(2, 21, 200);
  const next = (await processTreeProgress(f.root, f.io))!;
  assert.equal(next.cpuUsec, 310000);
  assert.equal(stepProgress(initial, { ...next, outputBytes: 0 }, 100, 100).stall, undefined);
  f.files.set("/proc/2/task/2/schedstat", "210000001 0 1");
  const slow = (await processTreeProgress(f.root, f.io))!;
  assert.ok(slow.cpuUsec > next.cpuUsec);
  assert.equal(
    stepProgress(
      stepProgress(undefined, { ...next, outputBytes: 0 }, 0, 100),
      { ...slow, outputBytes: 0 },
      100,
      100,
    ).stall,
    undefined,
  );
});

test("unreadable or replaced trees stay unknown and exits rearm observation", async () => {
  const f = fixture();
  const first = (await processTreeProgress(f.root, f.io))!;
  f.files.delete("/proc/2/stat");
  assert.equal(await processTreeProgress(f.root, f.io), undefined);
  f.files.set("/proc/1/task/3/children", "");
  const exited = (await processTreeProgress(f.root, f.io))!;
  assert.notEqual(first.identity, exited.identity);
  assert.equal(
    stepProgress(
      stepProgress(undefined, { ...first, outputBytes: 0 }, 0, 100),
      { ...exited, outputBytes: 0 },
      100,
      100,
    ).stall,
    undefined,
  );
  f.stats(1, 10, 999);
  assert.equal(await processTreeProgress(f.root, f.io), undefined);
});
