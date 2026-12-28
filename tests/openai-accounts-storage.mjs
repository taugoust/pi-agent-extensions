import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createRequire } from "node:module";
const sdkRequire = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { createJiti } = sdkRequire("jiti");

const jiti = createJiti(import.meta.url);
const module = await jiti.import("../openai-accounts/account-store.ts");
const storageModule = await jiti.import("../openai-accounts/storage.ts");
const { AccountStore } = module;
const { FileAccountStorageBackend } = storageModule;

function waitForLine(child, expected) {
  return new Promise((resolve, reject) => {
    let output = "";
    const onData = (chunk) => {
      output += chunk.toString();
      if (output.includes(expected)) {
        child.stdout.off("data", onData);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code !== 0) reject(new Error(`lock worker exited ${code}: ${output}`));
    });
  });
}

function lockWorker(filePath, value) {
  const codingAgent = pathToFileURL(sdkRequire.resolve("jiti")).href;
  const storage = pathToFileURL(join(process.cwd(), "openai-accounts/storage.ts")).href;
  const code = `
    import { createJiti } from ${JSON.stringify(codingAgent)};
    const jiti = createJiti(import.meta.url);
    const { FileAccountStorageBackend } = await jiti.import(${JSON.stringify(storage)});
    const backend = new FileAccountStorageBackend(process.argv[1]);
    await backend.withLockAsync(async (current) => {
      const released = new Promise((resolve) => process.stdin.once("data", resolve));
      process.stdout.write("ACQUIRED\\n");
      await released;
      return { result: null, next: (current ?? "") + process.argv[2] };
    });
    process.stdin.destroy();
  `;
  return spawn(process.execPath, ["--input-type=module", "-e", code, filePath, value], {
    stdio: ["pipe", "pipe", "pipe"],
  });
}

test(
  "account updates preserve inert provider sections and publish private atomic " + "files",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pae-account-store-"));
    const file = join(root, "pi-accounts.json");
    try {
      const store = new AccountStore(new FileAccountStorageBackend(file));
      await store.writeRawForTest(
        JSON.stringify({
          version: 1,
          future: { keep: true },
          providers: {
            openai: { accounts: {} },
            "openai-codex": {
              active: "legacy",
              accounts: {
                legacy: { type: "oauth", access: "opaque", refresh: "opaque-refresh", expires: 1 },
              },
            },
            anthropic: { active: "work", accounts: { work: { future: [1, 2, 3] } } },
          },
        }),
      );
      await store.updateProvider("openai", (state) => ({
        ...state,
        accounts: { named: { type: "api_key", key: "local-fixture" } },
      }));
      const data = await store.readAsync();
      assert.equal(data.future.keep, true);
      assert.equal(data.providers["openai-codex"].active, "legacy");
      assert.equal(data.providers["openai-codex"].accounts.legacy.access, "opaque");
      assert.equal(data.providers.anthropic.accounts.work.future.length, 3);
      const legacy = join(root, "legacy.json");
      const migrated = join(root, "migrated.json");
      await writeFile(legacy, JSON.stringify(data.providers["openai-codex"]), { mode: 0o600 });
      assert.equal(
        (await module.migrateLegacyCodexAccountsFile(legacy, migrated)).status,
        "migrated",
      );
      const restored = await new AccountStore(new FileAccountStorageBackend(migrated)).readAsync();
      assert.equal(restored.providers["openai-codex"].active, "legacy");
      assert.equal((await stat(migrated)).mode & 0o777, 0o600);
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.equal((await stat(root)).mode & 0o777, 0o700);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "native providers keep same-named synthetic credentials and defaults " + "independent",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pae-account-providers-"));
    try {
      const store = new AccountStore(new FileAccountStorageBackend(join(root, "pi-accounts.json")));
      await store.updateProvider("openai", (state) => ({
        ...state,
        active: "personal",
        accounts: { personal: { type: "api_key", key: "fixture-openai" } },
      }));
      await store.updateProvider("openai-codex", (state) => ({
        ...state,
        active: "personal",
        accounts: {
          personal: {
            type: "oauth",
            access: "fixture-codex-access",
            refresh: "fixture-codex-refresh",
            expires: 4_000_000_000_000,
          },
        },
      }));
      const data = await store.readAsync();
      assert.equal(data.providers.openai.active, "personal");
      assert.equal(data.providers["openai-codex"].active, "personal");
      assert.equal(data.providers.openai.accounts.personal.key, "fixture-openai");
      assert.equal(data.providers["openai-codex"].accounts.personal.access, "fixture-codex-access");
      await store.updateProvider("openai", (state) => ({ ...state, active: undefined }));
      const restored = await store.readAsync();
      assert.equal(restored.providers.openai.active, undefined);
      assert.equal(restored.providers["openai-codex"].active, "personal");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("permanent flock serializes writers across JSON replacement and holder death", async () => {
  const root = await mkdtemp(join(tmpdir(), "pae-account-cross-process-"));
  const file = join(root, "pi-accounts.json");
  let first, second;
  try {
    first = lockWorker(file, "first");
    await waitForLine(first, "ACQUIRED");
    const inode = (await stat(`${file}.flock`)).ino;
    const backend = new FileAccountStorageBackend(file, { waitMs: 0 });
    await assert.rejects(
      backend.withLockAsync(async () => ({ result: null })),
      {
        code: "ELOCKED",
      },
    );
    const firstExit = once(first, "close");
    first.stdin.end("commit");
    assert.deepEqual(await firstExit, [0, null]);
    second = lockWorker(file, "second");
    await waitForLine(second, "ACQUIRED");
    await assert.rejects(
      backend.readAsync(async (raw) => raw),
      { code: "ELOCKED" },
    );
    const pending = new FileAccountStorageBackend(file).withLockAsync(async (current) => ({
      result: null,
      next: `${current}-last`,
    }));
    const secondExit = once(second, "close");
    second.kill("SIGKILL");
    await secondExit;
    await pending;
    assert.equal(await readFile(file, "utf8"), "first-last");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(`${file}.flock`)).ino, inode);
    assert.equal((await stat(`${file}.flock`)).mode & 0o777, 0o600);
  } finally {
    first?.kill("SIGKILL");
    second?.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
});

test("contended acquisition yields and cancellation joins it without publishing", async () => {
  const root = await mkdtemp(join(tmpdir(), "pae-account-cancel-"));
  const file = join(root, "pi-accounts.json");
  let holder;
  try {
    holder = lockWorker(file, "initial");
    await waitForLine(holder, "ACQUIRED");
    const backend = new FileAccountStorageBackend(file);
    const controller = new AbortController();
    let calls = 0;
    const mutation = async () => ({ result: ++calls, next: "cancelled" });
    const pending = backend.withLockAsync(mutation, controller.signal);
    const rejected = assert.rejects(pending, { name: "AbortError" });
    await setImmediate();
    assert.equal(calls, 0);
    controller.abort();
    await rejected;
    const exited = once(holder, "close");
    holder.stdin.end("commit");
    await exited;
    const during = new AbortController();
    await assert.rejects(
      backend.withLockAsync(async () => {
        during.abort();
        return mutation();
      }, during.signal),
      { name: "AbortError" },
    );
    assert.equal(calls, 1);
    assert.equal(await backend.readAsync(async (raw) => raw), "initial");
  } finally {
    holder?.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
});

test("storage rejects linked JSON and nonprivate or linked lock files", async () => {
  const root = await mkdtemp(join(tmpdir(), "pae-account-private-"));
  const file = join(root, "pi-accounts.json");
  const target = join(root, "target");
  try {
    await writeFile(target, "fixture", { mode: 0o600 });
    const backend = new FileAccountStorageBackend(file);
    let calls = 0;
    const mutation = async () => ({ result: ++calls, next: "changed" });
    for (const path of [file, `${file}.flock`]) {
      await rm(path, { force: true });
      await symlink(target, path);
      await assert.rejects(backend.withLockAsync(mutation));
      await rm(path);
    }
    await writeFile(`${file}.flock`, "", { mode: 0o600 });
    await chmod(`${file}.flock`, 0o644);
    await assert.rejects(backend.withLockAsync(mutation));
    assert.equal(calls, 0);
    assert.equal(await readFile(target, "utf8"), "fixture");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
