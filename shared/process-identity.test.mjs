import assert from "node:assert/strict";
import test from "node:test";
import {
  processGroupIdAsync,
  processIdentityEnvironment,
  processStartToken,
  sameProcessStartTokenFamily,
} from "./process-identity.mjs";

const stat = (pid, state = "S") => {
  const fields = Array(20).fill("0");
  fields[0] = state;
  fields[19] = "12345";
  return `${pid} (test process) ${fields.join(" ")} 0`;
};

test("Linux identity keeps the stable proc start token and rejects malformed state", () => {
  assert.equal(
    processStartToken(42, {
      platform: "linux",
      readFileSync(path) {
        assert.equal(path, "/proc/42/stat");
        return stat(42);
      },
    }),
    "linux-proc:12345",
  );
  assert.throws(() =>
    processStartToken(42, { platform: "linux", readFileSync: () => stat(42, "??") }),
  );
});

test("Linux process-group identity parses stat and reads the current process", async () => {
  const fields = Array(20).fill("0");
  fields[2] = "314";
  assert.equal(
    await processGroupIdAsync(42, {
      platform: "linux",
      readFile: async (path) => {
        assert.equal(path, "/proc/42/stat");
        return `42 (name with spaces) ${fields.join(" ")}`;
      },
    }),
    314,
  );
  assert.ok((await processGroupIdAsync(process.pid)) > 0);
  await assert.rejects(
    processGroupIdAsync(42, {
      platform: "linux",
      readFile: async () => `42 (broken) S 0 nope ${Array(17).fill("0").join(" ")}`,
    }),
  );
});

test("legacy token families compare only with compatible evidence", () => {
  assert.equal(sameProcessStartTokenFamily("12345", "67890"), true);
  assert.equal(sameProcessStartTokenFamily("12345", "ps-lstart:Mon Jun 8 12:34:56 2026"), false);
  assert.equal(sameProcessStartTokenFamily("unknown", "other"), false);
});

test("Linux owner environment retains the legacy machine and namespace evidence", () => {
  const identity = processIdentityEnvironment({
    platform: "linux",
    hostname: () => "linux-host",
    readFileSync(path) {
      if (path === "/etc/machine-id") return "machine\n";
      if (path === "/proc/sys/kernel/random/boot_id") return "boot\n";
      throw new Error(`unexpected read ${path}`);
    },
    readlinkSync: () => "pid:[4026531836]",
  });
  assert.deepEqual(identity, {
    hostname: "linux-host",
    machineId: "machine",
    bootId: "boot",
    pidNamespace: "pid:[4026531836]",
  });
});
