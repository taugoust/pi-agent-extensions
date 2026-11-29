import assert from "node:assert/strict";
import { lstat, mkdtemp, mkdir, realpath, rm, statfs, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openLocalDatabase, prepareDatabasePath, stateDatabasePath } from "./storage.ts";
import { MemoryStore } from "./store.ts";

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

test("local database opens real SQLite after filesystem validation", async (t) => {
  const fixture = await storageFixture(t);
  const path = join(fixture.local, "nested", "memory.db");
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
