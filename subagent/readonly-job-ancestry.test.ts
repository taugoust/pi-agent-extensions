import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  chmodSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { atomicPrivateJson, TuiWorkerStore } from "./tui-worker-store.ts";
import {
  readJobAncestry,
  createJobAncestryReader,
  ownsJob,
} from "../shared/readonly-job-ancestry.ts";
function fixture(depth = 3) {
  const root = mkdtempSync(join(tmpdir(), "job-ancestry-"));
  mkdirSync(join(root, "groups"), { mode: 0o700 });
  const manifests: any[] = [],
    groups: any[] = [];
  for (let i = 0; i <= depth; i++) {
    const id = (i + 1).toString(16).padStart(24, "0"),
      nonce = id.padStart(64, "0");
    const directory = join(root, "workers", id),
      store = new TuiWorkerStore(directory, true);
    const owner = i === depth ? "unrelated" : `session-${i}`;
    const manifest = {
      protocol: 1,
      ownerSessionId: owner,
      taskId: `subagent-task-${id}`,
      runtimeId: `runtime-${i}`,
      groupId: `subagent-job-${id}`,
      childId: `subagent-child-${id}`,
      attempt: 1,
      workerEpoch: id.padStart(32, "0"),
      controlToken: nonce,
      controlSocket: join(directory, "control.sock"),
      sessionFile: join(directory, "session.jsonl"),
      presentation: "background",
      launchMode: "none",
      operatorCapabilityHash: createHash("sha256").update(nonce).digest("hex"),
      placement: {
        socketPath: "/tmp/tmux",
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: `@${i}`,
        paneId: `%${i}`,
        ownershipNonce: nonce,
      },
    };
    store.writeManifest(manifest as any);
    writeFileSync(
      manifest.sessionFile,
      JSON.stringify({ type: "session", id: `session-${i + 1}` }) + "\n",
      { mode: 0o600 },
    );
    const group = {
      version: 1,
      id: manifest.groupId,
      owner,
      children: [
        {
          taskId: manifest.taskId,
          childId: manifest.childId,
          directory,
          attempt: 1,
          started: true,
          reaped: i % 2 === 0,
          operatorCapability: nonce,
        },
      ],
    };
    atomicPrivateJson(join(root, "groups", `${group.id}.json`), group);
    manifests.push(manifest);
    groups.push(group);
  }
  return { root, manifests, groups, close: () => rmSync(root, { recursive: true, force: true }) };
}
test(
  "verified direct, nested and grandchild sessions and broker child identities; unrelated and " +
    "infrastructure excluded",
  () => {
    const f = fixture();
    try {
      const proof = readJobAncestry(f.root, "session-0");
      for (let i = 0; i <= 3; i++) assert.ok(ownsJob(proof.owners, { sessionId: `session-${i}` }));
      for (let i = 0; i < 3; i++)
        assert.ok(
          ownsJob(proof.owners, { sessionId: `session-${i}`, childId: f.manifests[i].childId }),
        );
      assert.equal(ownsJob(proof.owners, { sessionId: "unrelated" }), false);
      assert.equal(
        ownsJob(proof.owners, { sessionId: "session-0", childId: f.manifests[3].childId }),
        false,
      );
      assert.equal(ownsJob(proof.owners, { sessionId: "session-3", infrastructure: true }), false);
      assert.equal(readJobAncestry(f.root, "session-0").fingerprint, proof.fingerprint);
      assert.deepEqual(
        proof.edges.map((edge) => [edge.ownerSessionId, edge.taskId, edge.childId, edge.sessionId]),
        f.manifests
          .slice(0, 3)
          .map((m, i) => [m.ownerSessionId, m.taskId, m.childId, `session-${i + 1}`]),
      );
    } finally {
      f.close();
    }
  },
);
test(
  "malformed attributable groups warn only reachable owners and do not perturb unrelated " +
    "cursors",
  () => {
    const f = fixture();
    try {
      const before = readJobAncestry(f.root, "session-0");
      // A readable legacy record belongs to another session, but cannot prove
      // any children. It must neither authorize them nor taint this cursor.
      const unrelated = f.groups[3];
      unrelated.version = 0;
      atomicPrivateJson(join(f.root, "groups", `${unrelated.id}.json`), unrelated);
      assert.deepEqual(readJobAncestry(f.root, "session-0"), before);
      const own = readJobAncestry(f.root, "unrelated");
      assert.equal(own.unavailable, true);
      assert.equal(ownsJob(own.owners, { sessionId: "session-4" }), false);
      // Reachability, rather than just the root owner, controls notices.
      f.groups[1].children = null;
      atomicPrivateJson(join(f.root, "groups", `${f.groups[1].id}.json`), f.groups[1]);
      const nested = readJobAncestry(f.root, "session-0");
      assert.equal(nested.unavailable, true);
      assert.equal(ownsJob(nested.owners, { sessionId: "session-2" }), false);
      assert.notEqual(nested.fingerprint, before.fingerprint);
    } finally {
      f.close();
    }
  },
);
test(
  "unattributable malformed records retain a conservative notice without granting " + "authority",
  () => {
    const f = fixture();
    try {
      const path = join(f.root, "groups", `${f.groups[3].id}.json`);
      for (const value of [null, { version: 1, children: [] }]) {
        atomicPrivateJson(path, value);
        const proof = readJobAncestry(f.root, "session-0");
        assert.equal(proof.unavailable, true);
        assert.equal(ownsJob(proof.owners, { sessionId: "session-4" }), false);
      }
      writeFileSync(path, "{broken", { mode: 0o600 });
      assert.equal(readJobAncestry(f.root, "session-0").unavailable, true);
    } finally {
      f.close();
    }
  },
);
test("repeated polls read live evidence, not unchanged settled group history", () => {
  const f = fixture(256);
  const readSync = fs.readSync;
  const alloc = Buffer.alloc;
  let reads = 0;
  let allocated = 0;
  try {
    for (const [index, group] of f.groups.entries()) {
      group.owner = index === 0 ? "session-0" : "unrelated";
      group.children[0].state = index === 0 ? "running" : "completed";
      group.children[0].reaped = index !== 0;
      atomicPrivateJson(join(f.root, "groups", `${group.id}.json`), group);
    }
    fs.readSync = ((...args: any[]) => {
      reads++;
      return (readSync as any)(...args);
    }) as any;
    Buffer.alloc = ((size: number, ...args: any[]) => {
      allocated += size;
      return (alloc as any)(size, ...args);
    }) as any;
    syncBuiltinESMExports();
    const poll = createJobAncestryReader(f.root, "session-0");
    const first = poll();
    assert.ok(reads > 256);
    for (let attempt = 0; attempt < 3; attempt++) {
      reads = allocated = 0;
      assert.deepEqual(poll(), first);
      assert.ok(reads <= 3, `Poll performed ${reads} evidence reads`);
      assert.ok(allocated < 20 * 1024, `Poll allocated ${allocated} buffer bytes`);
    }
    // A changed retained record must be revalidated before it grants another branch.
    f.groups[1].owner = "session-1";
    atomicPrivateJson(join(f.root, "groups", `${f.groups[1].id}.json`), f.groups[1]);
    const changed = poll();
    assert.ok(ownsJob(changed.owners, { sessionId: "session-2" }));
    const unrelated = f.groups.at(-1);
    unrelated.children = [null];
    atomicPrivateJson(join(f.root, "groups", `${unrelated.id}.json`), unrelated);
    assert.deepEqual(poll(), changed);
    chmodSync(join(f.root, "groups", `${f.groups[1].id}.json`), 0o666);
    assert.equal(ownsJob(poll().owners, { sessionId: "session-2" }), false);
    assert.equal(poll().unavailable, true);
  } finally {
    fs.readSync = readSync;
    Buffer.alloc = alloc;
    syncBuiltinESMExports();
    f.close();
  }
});

test("iterative ancestry crosses old depth32 limit, retaining idle/reaped evidence", () => {
  const f = fixture(45);
  try {
    assert.ok(ownsJob(readJobAncestry(f.root, "session-0").owners, { sessionId: "session-45" }));
  } finally {
    f.close();
  }
});
test("changed nonce/attempt/header, cycles and unsafe files fail closed", () => {
  const f = fixture();
  try {
    const before = readJobAncestry(f.root, "session-0").fingerprint;
    writeFileSync(f.manifests[2].sessionFile, '{"type":"session","id":"new-session"}\n', {
      mode: 0o600,
    });
    assert.notEqual(readJobAncestry(f.root, "session-0").fingerprint, before);
    writeFileSync(f.manifests[2].sessionFile, '{"type":"session","id":"session-0"}\n');
    const cyclic = readJobAncestry(f.root, "session-0");
    assert.equal(
      cyclic.owners.filter((owner) => owner.sessionId === "session-0" && !owner.childId).length,
      1,
    );
    assert.equal(ownsJob(cyclic.owners, { sessionId: "session-3" }), false);
    writeFileSync(f.manifests[2].sessionFile, '{"type":"session","id":"session-3"}\n');
    f.groups[1].children[0].operatorCapability = "f".repeat(64);
    atomicPrivateJson(join(f.root, "groups", `${f.groups[1].id}.json`), f.groups[1]);
    assert.equal(readJobAncestry(f.root, "session-0").unavailable, true);
    assert.equal(
      ownsJob(readJobAncestry(f.root, "session-0").owners, { sessionId: "session-2" }),
      false,
    );
    assert.equal(
      readJobAncestry(f.root, "session-0").edges.some((edge) => edge.sessionId === "session-2"),
      false,
      "nonce mismatch cannot contribute a presentation edge",
    );
    f.groups[1].children[0].operatorCapability = f.manifests[1].controlToken;
    f.groups[1].children[0].attempt = 2;
    atomicPrivateJson(join(f.root, "groups", `${f.groups[1].id}.json`), f.groups[1]);
    assert.equal(readJobAncestry(f.root, "session-0").unavailable, true);
  } finally {
    f.close();
  }
});
test(
  "headless foreground retained nonce evidence authorizes its session, not unrelated " + "workers",
  () => {
    const f = fixture();
    try {
      mkdirSync(join(f.root, "headless-groups"), { mode: 0o700 });
      const group = f.groups[0],
        manifest = f.manifests[0];
      group.ownerToken = "parent-process-token";
      group.children[0].launcherToken = "123:456";
      group.children[0].launcherPid = 123;
      manifest.execution = "rpc-headless";
      manifest.operatorCapabilityHash = undefined;
      manifest.processToken = "123:456";
      manifest.processPid = 123;
      manifest.foregroundOwner = { pid: 321, token: group.ownerToken };
      atomicPrivateJson(join(f.root, "groups", `${group.id}.json`), group);
      renameSync(
        join(f.root, "groups", `${group.id}.json`),
        join(f.root, "headless-groups", `${group.id}.json`),
      );
      atomicPrivateJson(join(group.children[0].directory, "manifest.json"), manifest);
      assert.ok(ownsJob(readJobAncestry(f.root, "session-0").owners, { sessionId: "session-3" }));
      manifest.processToken = "123:789";
      atomicPrivateJson(join(group.children[0].directory, "manifest.json"), manifest);
      const stale = readJobAncestry(f.root, "session-0");
      assert.equal(stale.unavailable, true);
      assert.equal(ownsJob(stale.owners, { sessionId: "session-1" }), false);
    } finally {
      f.close();
    }
  },
);
test(
  "legacy capability and stale missing manifests are unavailable, but unstarted workers need " +
    "no manifest",
  () => {
    for (const scenario of ["legacy-capability", "missing-started", "missing-unstarted"]) {
      const f = fixture();
      try {
        const child = f.groups[0].children[0];
        if (scenario === "legacy-capability") delete child.operatorCapability;
        else {
          rmSync(join(child.directory, "manifest.json"));
          child.started = scenario === "missing-started";
        }
        atomicPrivateJson(join(f.root, "groups", `${f.groups[0].id}.json`), f.groups[0]);
        const proof = readJobAncestry(f.root, "session-0");
        assert.equal(
          proof.unavailable,
          scenario === "missing-unstarted" ? undefined : true,
          scenario,
        );
        assert.equal(ownsJob(proof.owners, { sessionId: "session-1" }), false, scenario);
        assert.equal(ownsJob(proof.owners, { sessionId: "session-0" }), true, scenario);
      } finally {
        f.close();
      }
    }
  },
);
test("evidence allocations match opened sizes and ancestry results stay unchanged", (t) => {
  const f = fixture();
  try {
    const before = readJobAncestry(f.root, "session-0");
    const sizes: number[] = [];
    const allocate = Buffer.alloc;
    t.mock.method(Buffer, "alloc", (size: number, ...args: any[]) => {
      sizes.push(size);
      return allocate(size, ...args);
    });
    assert.deepEqual(readJobAncestry(f.root, "session-0"), before);
    const evidence = [
      ...f.groups.map((group) => join(f.root, "groups", `${group.id}.json`)),
      ...f.manifests
        .slice(0, 3)
        .map((manifest) => join(dirname(manifest.sessionFile), "manifest.json")),
    ];
    assert.deepEqual(
      sizes.filter((size) => size !== 8192).sort((a, b) => a - b),
      evidence.map((path) => fs.statSync(path).size + 1).sort((a, b) => a - b),
    );
    assert.ok(sizes.every((size) => size < 256 * 1024));
  } finally {
    f.close();
  }
});
test("oversized or changing evidence never authorizes a branch", (t) => {
  const originalRead = fs.readSync;
  const originalOpen = fs.openSync;
  for (const change of ["oversized", "grow", "grow-after-read", "shrink", "permissions"]) {
    const f = fixture();
    const path = join(f.groups[0].children[0].directory, "manifest.json");
    try {
      if (change === "oversized") writeFileSync(path, " ".repeat(256 * 1024 + 1));
      let changed = false;
      let targetFd: number | undefined;
      t.mock.method(fs, "openSync", (openedPath: string, ...args: any[]) => {
        const fd = originalOpen(openedPath, ...args);
        if (openedPath === path) targetFd = fd;
        return fd;
      });
      t.mock.method(fs, "readSync", (fd: number, bytes: Buffer, ...args: any[]) => {
        const target = !changed && fd === targetFd;
        if (target) {
          changed = true;
          if (change === "grow") fs.appendFileSync(path, " ");
          if (change === "shrink") fs.truncateSync(path, 1);
        }
        const count = originalRead(fd, bytes, ...args);
        if (target && change === "grow-after-read") fs.appendFileSync(path, " ");
        if (target && change === "permissions") chmodSync(path, 0o644);
        return count;
      });
      syncBuiltinESMExports();
      const proof = readJobAncestry(f.root, "session-0");
      assert.equal(proof.unavailable, true, change);
      assert.equal(ownsJob(proof.owners, { sessionId: "session-1" }), false, change);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      f.close();
    }
  }
});
test("ancestry byte capacity fails explicitly rather than returning a partial scope", () => {
  const f = fixture();
  try {
    assert.throws(() => readJobAncestry(f.root, "session-0", 1));
    assert.throws(() => readJobAncestry(f.root, "session-0", 0));
    assert.throws(() => readJobAncestry(f.root, "session-0", Number.MAX_SAFE_INTEGER));
  } finally {
    f.close();
  }
});
test("non-regular evidence cannot block read-only discovery", () => {
  const f = fixture();
  try {
    const path = f.manifests[0].sessionFile;
    rmSync(path);
    assert.equal(spawnSync("mkfifo", ["-m", "600", path]).status, 0);
    assert.equal(readJobAncestry(f.root, "session-0").unavailable, true);
    const manifest = join(f.groups[0].children[0].directory, "manifest.json");
    rmSync(manifest);
    assert.equal(spawnSync("mkfifo", ["-m", "600", manifest]).status, 0);
    assert.equal(readJobAncestry(f.root, "session-0").unavailable, true);
  } finally {
    f.close();
  }
});
test("symlinked worker/session paths and writable session files grant no ownership", () => {
  const f = fixture();
  try {
    // Older workers saved readable transcripts inside their private directory.
    chmodSync(f.manifests[0].sessionFile, 0o644);
    assert.equal(readJobAncestry(f.root, "session-0").unavailable, undefined);
    assert.equal(
      ownsJob(readJobAncestry(f.root, "session-0").owners, { sessionId: "session-1" }),
      true,
    );
    for (const mode of [0o664, 0o646]) {
      chmodSync(f.manifests[0].sessionFile, mode);
      assert.equal(readJobAncestry(f.root, "session-0").unavailable, true, mode.toString(8));
      assert.equal(
        ownsJob(readJobAncestry(f.root, "session-0").owners, { sessionId: "session-1" }),
        false,
      );
    }
    chmodSync(f.manifests[0].sessionFile, 0o600);
    rmSync(f.manifests[0].sessionFile);
    symlinkSync(f.manifests[1].sessionFile, f.manifests[0].sessionFile);
    assert.equal(readJobAncestry(f.root, "session-0").unavailable, true);
  } finally {
    f.close();
  }
});
