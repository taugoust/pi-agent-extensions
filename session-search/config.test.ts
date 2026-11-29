import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertIndexFilesSafe,
  assertLocalFilesystem,
  getIndexDirectory,
  ensureLocalIndexDir,
  resolveStateDir,
} from "./config.ts";

test("test process uses an isolated, explicitly configured environment", () => {
  const required = [
    "HOME",
    "USER",
    "LOGNAME",
    "PI_CODING_AGENT_DIR",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
  ];
  for (const name of required) assert.ok(process.env[name], `${name} must be set`);
  if (process.platform === "linux") {
    const entries = readFileSync("/proc/self/environ", "utf8").split("\0");
    const environment = new Map(
      entries.filter(Boolean).map((entry: string) => {
        const separator = entry.indexOf("=");
        return [entry.slice(0, separator), entry.slice(separator + 1)];
      }),
    );
    for (const name of required) assert.equal(environment.get(name), process.env[name]);
  }
});

test("session index state uses the XDG state tree, not the Pi agent directory", () => {
  assert.equal(
    resolveStateDir({ XDG_STATE_HOME: "/isolated/state" }),
    "/isolated/state/pi/session-search",
  );
  assert.throws(() => resolveStateDir({ XDG_STATE_HOME: "relative" }), /absolute/);
});

test("session index state creation rejects symlinks without touching their target", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-search-state-"));
  const real = join(root, "real");
  const link = join(root, "link");
  try {
    await mkdir(real);
    await symlink(real, link);
    assert.throws(() => ensureLocalIndexDir(join(link, "index")), /symlinked state path/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("NFS filesystem checks cover Linux and Darwin filesystem identities", () => {
  assert.throws(() => assertLocalFilesystem(0x6969, "/nfs/state", "linux"), /NFS/);
  assert.throws(() => assertLocalFilesystem(2, "/net/state", "darwin"), /NFS/);
  assert.doesNotThrow(() => assertLocalFilesystem(0xef53, "/local/state", "linux"));
  assert.doesNotThrow(() => assertLocalFilesystem(0xef53, "/local/state", "darwin"));
});

test("index namespaces separate different session roots under XDG state", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-search-namespaces-"));
  try {
    const first = getIndexDirectory([join(root, "sessions", "project-a")], {
      XDG_STATE_HOME: root,
    });
    const second = getIndexDirectory([join(root, "sessions", "project-b")], {
      XDG_STATE_HOME: root,
    });
    const semantic = getIndexDirectory(
      [join(root, "sessions", "project-a")],
      { XDG_STATE_HOME: root },
      { type: "ollama", model: "nomic-embed-text" },
    );
    assert.notEqual(first, second);
    assert.notEqual(first, semantic);
    assert.ok(first.startsWith(join(root, "pi", "session-search")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("database and SQLite sidecar symlinks are rejected", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-search-sidecar-"));
  try {
    await symlink(join(root, "outside"), join(root, "sessions-fts.db-wal"));
    assert.throws(() => assertIndexFilesSafe(root), /symlinked database file/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("index directory is created with local state only", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-search-index-"));
  const target = join(root, "pi", "session-search");
  try {
    assert.equal(ensureLocalIndexDir(target), target);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
