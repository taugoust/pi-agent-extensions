import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  statfs,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openLocalDatabase, prepareDatabasePath, stateDatabasePath } from "./storage.ts";
import { CURRENT_SCHEMA_VERSION, MemoryStore, preflightSchemaCompatibility } from "./store.ts";

async function storageFixture(t: any) {
  const root = await mkdtemp(join(process.env.XDG_STATE_HOME!, "storage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = join(root, "local");
  const remote = join(root, "remote");
  await mkdir(local);
  await mkdir(remote);
  const checked: string[] = [];
  const ops = {
    realpath,
    mkdir,
    lstat,
    statfs: async (path: any) => {
      const resolved = String(path);
      checked.push(resolved);
      const stats = await statfs(path);
      return { ...stats, type: resolved.startsWith(remote) ? 0x6969 : stats.type };
    },
  };
  return { root, local, remote, checked, ops };
}

test("database location uses XDG state, never XDG data", () => {
  assert.equal(
    stateDatabasePath({ HOME: "/home/test", XDG_STATE_HOME: "/local/state" }),
    "/local/state/pi-memory/memory.db",
  );
  assert.equal(
    stateDatabasePath({ HOME: "/home/test", XDG_DATA_HOME: "/remote/data" }),
    "/home/test/.local/state/pi-memory/memory.db",
  );
});

test("unset HOME falls back to the operating-system home rather than cwd", () => {
  const expected = join(homedir(), ".local", "state", "pi-memory", "memory.db");
  assert.equal(stateDatabasePath({}), expected);
  assert.equal(stateDatabasePath({ HOME: "" }), expected);
});

async function fileSnapshot(path: string) {
  const metadata = await stat(path, { bigint: true });
  return {
    bytes: await readFile(path),
    mtimeNs: metadata.mtimeNs,
  };
}

test("preflight accepts old/current versions and leaves missing databases absent", async (t) => {
  const fixture = await storageFixture(t);
  const legacyPath = join(fixture.local, "legacy.db");
  const legacy = new DatabaseSync(legacyPath);
  legacy.close();
  assert.doesNotThrow(() => preflightSchemaCompatibility(legacyPath));

  const currentPath = join(fixture.local, "current.db");
  const store = new MemoryStore(currentPath);
  store.close();
  assert.equal(CURRENT_SCHEMA_VERSION, 1);
  assert.doesNotThrow(() => preflightSchemaCompatibility(currentPath));

  const missingPath = join(fixture.local, "missing", "memory.db");
  assert.doesNotThrow(() => preflightSchemaCompatibility(missingPath));
  await assert.rejects(lstat(missingPath), { code: "ENOENT" });
  await assert.rejects(lstat(join(fixture.local, "missing")), { code: "ENOENT" });
});

test("newer WAL schema is refused without modifying database or WAL", async (t) => {
  const fixture = await storageFixture(t);
  const path = join(fixture.local, "future.db");
  const writer = new DatabaseSync(path);
  writer.exec("PRAGMA journal_mode = WAL");
  writer.exec("CREATE TABLE retained (value TEXT)");
  writer.exec("INSERT INTO retained VALUES ('preserve me')");
  writer.exec("PRAGMA user_version = 2");
  const beforeDatabase = await fileSnapshot(path);
  const beforeWal = await fileSnapshot(`${path}-wal`);

  assert.throws(() => preflightSchemaCompatibility(path), /newer than supported schema/);
  assert.throws(() => new MemoryStore(path), /newer than supported schema/);

  const afterDatabase = await fileSnapshot(path);
  const afterWal = await fileSnapshot(`${path}-wal`);
  assert.deepEqual(afterDatabase, beforeDatabase);
  assert.deepEqual(afterWal, beforeWal);
  // SQLite updates coordination state in -shm while reading an active WAL database.
  assert.equal(writer.prepare("PRAGMA user_version").get()?.user_version, 2);
  assert.equal(writer.prepare("SELECT value FROM retained").get()?.value, "preserve me");
  writer.close();
});

test("failed migrations propagate and leave the version legacy", async (t) => {
  const fixture = await storageFixture(t);
  const path = join(fixture.local, "broken.db");
  const database = new DatabaseSync(path);
  database.exec("CREATE VIEW semantic AS SELECT 1 AS value");
  database.close();

  assert.throws(() => new MemoryStore(path), /Cannot add a column to a view/);
  const verify = new DatabaseSync(path, { readOnly: true });
  assert.equal(verify.prepare("PRAGMA user_version").get()?.user_version, 0);
  assert.equal(
    verify.prepare("SELECT name FROM sqlite_master WHERE name = 'lessons'").get(),
    undefined,
  );
  verify.close();
});

test("preflight preserves local-filesystem and symlink guards", async (t) => {
  const fixture = await storageFixture(t);
  const path = join(fixture.local, "linked.db");
  await symlink(join(fixture.remote, "target"), path);
  assert.throws(() => preflightSchemaCompatibility(path), /symlinked database files/);
  assert.doesNotThrow(() => preflightSchemaCompatibility(join(fixture.local, "missing.db")));
});

test("local database opens real SQLite with private database and sidecar files", async (t) => {
  const fixture = await storageFixture(t);
  const path = join(fixture.local, "nested", "memory.db");
  await mkdir(dirname(path), { mode: 0o755 });
  const store = await openLocalDatabase(
    path,
    (prepared) => {
      assert.ok(fixture.checked.length > 0);
      return new MemoryStore(prepared);
    },
    fixture.ops as any,
  );
  t.after(() => store.close());
  store.addSemantic("pref.editor", "helix");
  assert.equal(store.getSemantic("pref.editor")?.value, "helix");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(path))).mode & 0o777, 0o755);
  for (const suffix of ["-wal", "-shm"]) {
    assert.equal((await stat(`${path}${suffix}`)).mode & 0o777, 0o600);
  }
});

test("owner-only permissions remain under a restrictive umask", async (t) => {
  const fixture = await storageFixture(t);
  const path = join(fixture.local, "restricted-umask.db");
  const previous = process.umask(0o077);
  let store: MemoryStore | undefined;
  try {
    store = new MemoryStore(path);
  } finally {
    process.umask(previous);
  }
  t.after(() => store?.close());
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test("opening an existing permissive database and sidecars makes them private", async (t) => {
  const fixture = await storageFixture(t);
  const path = join(fixture.local, "existing.db");
  const prior = new MemoryStore(path);
  prior.addSemantic("pref.editor", "helix");
  await chmod(path, 0o644);
  for (const suffix of ["-wal", "-shm"]) {
    await chmod(`${path}${suffix}`, 0o644);
  }

  const store = new MemoryStore(path);
  t.after(() => {
    store.close();
    prior.close();
  });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(fixture.local)).mode & 0o777, 0o755);
  for (const suffix of ["-wal", "-shm"]) {
    assert.equal((await stat(`${path}${suffix}`)).mode & 0o777, 0o600);
  }
});

for (const target of ["directory", "database", "-wal", "-shm", "-journal"]) {
  for (const dangling of [false, true]) {
    const kind = dangling ? "dangling" : "existing";
    const description = `reject ${kind} ${target} symlink before open`;
    test(description, async (t) => {
      const fixture = await storageFixture(t);
      const destination = join(fixture.remote, "target");
      if (!dangling) {
        if (target === "directory") await mkdir(destination);
        else await writeFile(destination, "");
      }
      const path = join(fixture.local, "memory.db");
      if (target === "directory") {
        await symlink(destination, join(fixture.local, "linked"));
      } else {
        const suffix = target === "database" ? "" : target;
        await symlink(destination, `${path}${suffix}`);
      }
      const databasePath =
        target === "directory" ? join(fixture.local, "linked", "memory.db") : path;
      let opened = false;
      await assert.rejects(
        openLocalDatabase(
          databasePath,
          () => {
            opened = true;
          },
          fixture.ops as any,
        ),
      );
      assert.equal(opened, false);
    });
  }
}

test("NFS parent is refused before mkdir and constructor", async (t) => {
  const fixture = await storageFixture(t);
  let created = false;
  const ops = {
    ...fixture.ops,
    mkdir: async () => {
      created = true;
    },
  };
  await assert.rejects(prepareDatabasePath(join(fixture.remote, "new", "memory.db"), ops as any));
  assert.equal(created, false);
});

test("filesystem lookup errors fail closed", async (t) => {
  const fixture = await storageFixture(t);
  const ops = {
    ...fixture.ops,
    statfs: async () => {
      throw new Error("filesystem unavailable");
    },
  };
  let opened = false;
  await assert.rejects(
    openLocalDatabase(
      join(fixture.local, "memory.db"),
      () => {
        opened = true;
      },
      ops as any,
    ),
  );
  assert.equal(opened, false);
});
