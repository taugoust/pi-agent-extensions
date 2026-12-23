import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Keep Pi's agent directory isolated before importing the routing helpers.
const home = mkdtempSync(join(tmpdir(), "pi-auto-account-route-test-"));
for (const name of Object.keys(process.env)) {
  if (name.startsWith("PI_")) delete process.env[name];
}
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = join(home, "config");
process.env.XDG_DATA_HOME = join(home, "data");
process.env.XDG_STATE_HOME = join(home, "state");
process.env.PI_CODING_AGENT_DIR = join(home, "agent");

const {
  installPiAutoHostAccountEnforcement,
  registerPiAutoHostAccountStartupFailure,
  PI_AUTO_HOST_ACCOUNT_STORE_FILE_ENV,
} = await import("./pi-auto-host-account-enforcement.ts");
const { preflightPiAutoAccountRoute, preflightPiAutoHostAccountRoute } =
  await import("./pi-auto-account-routing.ts");
const { SESSION_ROUTING_FILE_ENV, SESSION_ROUTING_OWNER_ENV, writeSessionRoutingProfile } =
  await import("../shared/session-routing.ts");

const root = mkdtempSync(join(tmpdir(), "pi-auto-account-route-files-"));
chmodSync(root, 0o700);
const routeFile = join(root, "profile.json");
const owner = "host-owner-session";
const profile = (accountId: string | null) => ({
  version: 1 as const,
  ownerSessionId: owner,
  providerId: "openai-codex",
  accountId,
  revision: 3,
});
const routedEnv = (file = routeFile, accountId: string | null = "work") => {
  writeSessionRoutingProfile(file, profile(accountId));
  return { [SESSION_ROUTING_FILE_ENV]: file, [SESSION_ROUTING_OWNER_ENV]: owner };
};
const store = (accounts: Record<string, unknown> = {}) => ({
  async readProviderAsync(providerId: string) {
    assert.equal(providerId, "openai-codex");
    return { accounts };
  },
});

test("routed account preflight accepts the owner-bound named account", async () => {
  const env = routedEnv();
  assert.deepEqual(
    await preflightPiAutoAccountRoute(env, store({ work: { type: "oauth" } })),
    profile("work"),
  );
});

test("explicit default auth does not require a named-account lookup", async () => {
  const env = routedEnv(routeFile, null);
  let reads = 0;
  const fakeStore = {
    async readProviderAsync() {
      reads++;
      return { accounts: {} };
    },
  };
  assert.deepEqual(await preflightPiAutoAccountRoute(env, fakeStore), profile(null));
  assert.equal(reads, 0);
});

test("host preflight loads the original store only for a complete routed binding", async () => {
  const env = routedEnv();
  const originalAgentDir = join(root, "original-agent");
  let loadedPath = "";
  const profileResult = await preflightPiAutoHostAccountRoute(env, originalAgentDir, {
    async loadStore(filePath) {
      loadedPath = filePath;
      return store({ work: { type: "oauth" } });
    },
  });
  assert.deepEqual(profileResult, profile("work"));
  assert.equal(loadedPath, join(originalAgentDir, "pi-accounts.json"));

  let loads = 0;
  assert.equal(
    await preflightPiAutoHostAccountRoute({}, undefined, {
      async loadStore() {
        loads++;
        return store();
      },
    }),
    undefined,
  );
  assert.equal(loads, 0);
});

test("unrouted pi-auto skips all account work", async () => {
  let loads = 0;
  const env = { [PI_AUTO_HOST_ACCOUNT_STORE_FILE_ENV]: join(root, "host", "pi-accounts.json") };
  assert.equal(
    await installPiAutoHostAccountEnforcement({} as any, env, async () => {
      loads++;
      throw new Error("must not load account code");
    }),
    undefined,
  );
  assert.equal(loads, 0);
  assert.equal(PI_AUTO_HOST_ACCOUNT_STORE_FILE_ENV in env, false);
});

test("missing named account rejects before delegated work", async () => {
  const env = routedEnv();
  let delegatedWorkStarted = false;
  await assert.rejects(async () => {
    await preflightPiAutoAccountRoute(env, store({}));
    delegatedWorkStarted = true;
  }, /account is unavailable/);
  assert.equal(delegatedWorkStarted, false);
});

test("incomplete and owner-mismatched routes reject closed", async () => {
  await assert.rejects(
    preflightPiAutoAccountRoute({ [SESSION_ROUTING_FILE_ENV]: routeFile }, store()),
    /Incomplete inherited account routing/,
  );
  const env = routedEnv();
  await assert.rejects(
    preflightPiAutoAccountRoute({ ...env, [SESSION_ROUTING_OWNER_ENV]: "another-owner" }, store()),
  );
});

test("host enforcement captures authority then clears route and store paths", async () => {
  const env = {
    ...routedEnv(),
    [PI_AUTO_HOST_ACCOUNT_STORE_FILE_ENV]: join(root, "host", "pi-accounts.json"),
  };
  const pi = {} as any;
  let loads = 0;
  let installed = 0;
  const loader = async () => {
    loads++;
    return {
      store: store({ work: { type: "oauth" } }),
      accountsExtension(_pi, dependencies) {
        installed++;
        assert.deepEqual(dependencies.routingEnvironment, {
          [SESSION_ROUTING_FILE_ENV]: routeFile,
          [SESSION_ROUTING_OWNER_ENV]: owner,
        });
      },
    };
  };
  const result = await installPiAutoHostAccountEnforcement(pi, env, loader);
  const goalInstall = await installPiAutoHostAccountEnforcement(pi, env, async () => {
    throw new Error("common host extension must be idempotent for the Goal helper");
  });
  assert.equal(result?.accountId, "work");
  assert.deepEqual(goalInstall, result);
  assert.equal(loads, 1);
  assert.equal(installed, 1);
  assert.equal(SESSION_ROUTING_FILE_ENV in env, false);
  assert.equal(SESSION_ROUTING_OWNER_ENV in env, false);
  assert.equal(PI_AUTO_HOST_ACCOUNT_STORE_FILE_ENV in env, false);
  const guestEnv = { ...env };
  assert.equal(SESSION_ROUTING_FILE_ENV in guestEnv, false);
  assert.equal(SESSION_ROUTING_OWNER_ENV in guestEnv, false);
  assert.equal(PI_AUTO_HOST_ACCOUNT_STORE_FILE_ENV in guestEnv, false);
});

test("failed route startup notifies, sets a failing exit code and shuts Pi down", async () => {
  const previousExitCode = process.exitCode;
  let handler: ((event: unknown, ctx: any) => Promise<void>) | undefined;
  let notified = false;
  let shutdown = false;
  let registrations = 0;
  try {
    process.exitCode = 0;
    const pi = {
      on(event, callback) {
        assert.equal(event, "session_start");
        registrations++;
        handler = callback as typeof handler;
        return () => undefined;
      },
    };
    registerPiAutoHostAccountStartupFailure(pi as any);
    registerPiAutoHostAccountStartupFailure(pi as any);
    await handler?.(
      {},
      {
        hasUI: true,
        ui: {
          notify() {
            notified = true;
          },
        },
        shutdown() {
          shutdown = true;
        },
      },
    );
    assert.equal(registrations, 1);
    assert.equal(notified, true);
    assert.equal(shutdown, true);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = previousExitCode;
  }
});

test("malformed routing files reject without account lookup", async () => {
  const malformed = join(root, "malformed.json");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(malformed, "{}", { mode: 0o600 });
  let reads = 0;
  await assert.rejects(
    preflightPiAutoAccountRoute(
      { [SESSION_ROUTING_FILE_ENV]: malformed, [SESSION_ROUTING_OWNER_ENV]: owner },
      {
        async readProviderAsync() {
          reads++;
          return { accounts: { work: {} } };
        },
      },
    ),
  );
  assert.equal(reads, 0);
});

test.after(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});
