import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { resolveHcEndpoint } from "./dist/hc-endpoint.js";

test("hc endpoint discovery uses full config and never starts a core", async () => {
  const env = { ...process.env, HC_SESSION: " private " };
  const endpoint = () => resolveHcEndpoint(env.HC_TEST_PYTHON, env);
  mkdirSync(`${env.XDG_CONFIG_HOME}/herdr-core`, { recursive: true, mode: 0o700 });
  mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });
  const config = `${env.XDG_CONFIG_HOME}/herdr-core/config.toml`;
  const toml = `'socket' = """\nrelative/quoted\\u0020socket.sock"""\nshell = []\n`;
  writeFileSync(config, toml, { mode: 0o600 });
  assert.equal(await endpoint(), resolve("relative/quoted socket.sock"));
  writeFileSync(config, toml + 'notes = "not a bool"\n');
  assert.equal(await endpoint(), `${env.XDG_RUNTIME_DIR}/herdr-core/private.sock`);
  env.HC_SOCKET = `${env.HOME}/explicit.sock`;
  assert.equal(await endpoint(), env.HC_SOCKET);
  env.HC_SESSION = "../invalid";
  await assert.rejects(endpoint());
  env.HC_SESSION = " ";
  env.HC_SOCKET = "";
  env.XDG_CONFIG_HOME = `${env.HOME}/missing`;
  assert.equal(await endpoint(), `${env.XDG_RUNTIME_DIR}/herdr-core/default.sock`);
  assert.deepEqual(readdirSync(env.XDG_RUNTIME_DIR), []);
  assert.equal(existsSync(`${env.HOME}/.local/state`), false);
});
