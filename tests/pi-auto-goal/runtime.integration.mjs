// Full installed-Pi → saved Goal → real pi-microvm → host publication gate integration.
// Required paths come from tests/pi-auto-goal/nix-builder.nix and local flake outputs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { InstalledPiRpc } from "./installed-pi-rpc.mjs";

const requiredEnv = [
  "PI_AUTO_GOAL_PI_BIN",
  "PI_AUTO_GOAL_WORKFLOWS_EXTENSION",
  "PI_AUTO_GOAL_SUBAGENT_EXTENSION",
  "PI_AUTO_GOAL_MOCK_PROVIDER",
  "PI_AUTO_GOAL_WORKER_BIN",
  "PI_AUTO_GOAL_PI_AUTO_BIN",
  "PI_AUTO_GOAL_AGENTSH_BIN",
  "PI_AUTO_GOAL_PROFILE_FILE",
  "PI_AUTO_GOAL_SUDO_SHIM",
];
for (const name of requiredEnv) assert.ok(process.env[name], `${name} is required`);
for (const name of requiredEnv.filter((key) => key !== "PI_AUTO_GOAL_SUDO_SHIM")) {
  assert.ok(process.env[name].startsWith("/nix/store/"), `${name} must be an immutable Nix path`);
}
const progressExtension = join(
  dirname(dirname(process.env.PI_AUTO_GOAL_WORKFLOWS_EXTENSION)),
  "progress",
  "index.ts",
);
assert.ok(existsSync(progressExtension), "installed progress helper is required");
assert.ok(process.env.TMUX && process.env.TMUX_PANE, "run the integration from its owned PTY pane");
const sudoInfo = await stat("/run/wrappers/bin/sudo");
assert.ok(sudoInfo.mode & 0o4000, "pi-auto bootstrap requires setuid sudo");
assert.ok(process.env.PI_AUTO_GOAL_PROFILE_FILE.endsWith("pi-microvm.json"));

// Keep every runtime-owned HOME/XDG/PI root on the local /tmp filesystem. The
// worktree containing this test may be NFS and is never used for VM state.
const root = await mkdtemp(join("/tmp", "pga-goal-"));
const reposRoot = join(root, "repos");
const remoteRoot = join(root, "forge-remotes");
const repoOne = join(reposRoot, "one");
const repoTwo = join(reposRoot, "two");
const repoThree = join(reposRoot, "three");
const evidenceRoot = resolve(
  process.env.PI_AUTO_GOAL_EVIDENCE_DIR ?? "plans/pi-auto-goal/evidence",
);
await Promise.all(
  [reposRoot, remoteRoot].map((path) => mkdir(path, { recursive: true, mode: 0o700 })),
);
const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const makeRepo = (name, withRemote) => {
  const path = join(reposRoot, name);
  mkdirSync(path);
  git(path, "init", "--template=", "--initial-branch=main");
  git(path, "config", "core.hooksPath", "/dev/null");
  git(path, "config", "user.name", "Pi Auto Goal fixture");
  git(path, "config", "user.email", "pi-auto-goal.invalid");
  writeFileSync(join(path, "seed.txt"), `baseline-${name}\n`);
  git(path, "add", "seed.txt");
  git(path, "-c", "commit.gpgsign=false", "commit", "-m", `baseline ${name}`);
  if (withRemote) {
    const bare = join(remoteRoot, `${name}.git`);
    mkdirSync(bare);
    git(bare, "init", "--bare", "--template=", "--initial-branch=main");
    git(path, "remote", "add", "origin", `https://github.com/pi-auto-goal/${name}.git`);
    git(path, "remote", "set-url", "--add", "--push", "origin", `file://${bare}`);
    git(path, "push", "--quiet", "-u", "origin", "main");
  }
  return path;
};
const baselines = {};
let pi;
let failure;
const preflightDone = Symbol("preflight complete");
let goalId;
let childId;
let draftId;
let workerManifest;
const evidence = {
  startedAt: new Date().toISOString(),
  runtimeRoot: root,
  packagePaths: Object.fromEntries(requiredEnv.map((name) => [name, process.env[name]])),
  assertions: {},
  checks: [],
};
// Keep the exact owned root discoverable even if an outer timeout interrupts the driver.
await mkdir(evidenceRoot, { recursive: true });
await writeFile(
  join(evidenceRoot, "runtime.integration.json"),
  `${JSON.stringify(evidence, null, 2)}\n`,
);
console.log(`Pi-auto Goal fixture runtime root: ${root}`);

function check(name, condition, evidenceValue = true) {
  assert.ok(condition, `failed integration assertion: ${name}`);
  evidence.assertions[name] = evidenceValue;
  evidence.checks.push(name);
}

function latestGoal(snapshot) {
  return snapshot.delegatedGoals.entries.find((entry) => entry.id === goalId);
}

async function runRootBashPrompt(prompt, commandIncludes) {
  const before = (await pi.getEntries()).length;
  await pi.promptAndWait(prompt);
  const entries = await pi.getEntries();
  const resultIndex = entries.findLastIndex(
    (record) =>
      record.type === "message" &&
      record.message?.role === "toolResult" &&
      record.message?.toolName === "bash",
  );
  assert.ok(resultIndex >= before, `root Pi did not execute a bash tool call for ${prompt}`);
  const result = entries[resultIndex].message;
  assert.notEqual(result.isError, true, `root bash failed: ${JSON.stringify(result.content)}`);
  const callId = result.toolCallId;
  const call = entries
    .slice(0, resultIndex)
    .reverse()
    .flatMap((record) =>
      record.type === "message" && record.message?.role === "assistant"
        ? (record.message.content ?? [])
        : [],
    )
    .find((part) => part.type === "toolCall" && part.id === callId);
  assert.ok(call, `root Pi bash call record is missing for ${prompt}`);
  assert.ok(
    call.arguments.command.includes(commandIncludes),
    `root Pi did not call the expected host command: ${call.arguments.command}`,
  );
  return { command: call.arguments.command, result };
}

async function waitSnapshot(predicate, label, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pi.takeHostSnapshot();
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

function assertOnlyPiAutoBootstrapCalls(text) {
  const passed = [];
  for (const line of text.split("\n").filter(Boolean)) {
    if (line.startsWith("passed ")) {
      const match = /--lease (lease-[0-9a-f-]{36}) --runtime ([^ ]+)/.exec(line);
      assert.ok(match, `unexpected passed sudo call: ${line}`);
      assert.equal(match[2], process.env.PI_AUTO_GOAL_HELPER_RUNTIME ?? "192h");
      passed.push(match[1]);
      continue;
    }
    if (line.startsWith("refused ")) {
      assert.match(line, /^refused -n test -r \/run\/secrets\/agentsh-api-keys\.yaml$/);
      continue;
    }
    assert.match(line, /^exit 0$/);
  }
  check("only pi-auto lease-scoped sudo bootstrap passed", passed.length > 0, passed);
  return passed;
}

function assertLeaseReleased(lease) {
  const uid = String(process.getuid());
  const directory = `/run/agentsh/nethelper/${uid}/${lease}`;
  for (const leaf of ["nethelper.sock", "instance-credential", "bootstrap.json"])
    assert.equal(existsSync(join(directory, leaf)), false, `${lease}/${leaf} remains`);
  const unit = `agentsh-nethelper-ephemeral-${uid}-${lease.slice("lease-".length)}.service`;
  const active = spawnSync("systemctl", ["is-active", "--quiet", unit], { encoding: "utf8" });
  assert.notEqual(active.status, 0, `temporary helper unit is still active: ${unit}`);
  evidence.checks.push(`lease released: ${lease}`);
}

try {
  const baselineOne = makeRepo("one", true);
  const baselineTwo = makeRepo("two", true);
  const baselineThree = makeRepo("three", false);
  baselines.one = git(baselineOne, "rev-parse", "HEAD");
  baselines.two = git(baselineTwo, "rev-parse", "HEAD");
  baselines.three = git(baselineThree, "rev-parse", "HEAD");
  check("two explicit repo fixture with unassigned sibling", true, {
    one: baselineOne,
    two: baselineTwo,
    sibling: baselineThree,
  });
  check(
    "fixture remotes map to deterministic forge repositories",
    git(baselineOne, "remote", "get-url", "origin") === "https://github.com/pi-auto-goal/one.git" &&
      git(baselineTwo, "remote", "get-url", "origin") === "https://github.com/pi-auto-goal/two.git",
  );

  const hostSentinel = `host-only-${Date.now()}-${Math.random()}`;
  pi = await InstalledPiRpc.start({
    piBin: process.env.PI_AUTO_GOAL_PI_BIN,
    cwd: reposRoot,
    root: join(root, "pi-state"),
    sessionFile: join(root, "parent-session.jsonl"),
    extensionPaths: [
      process.env.PI_AUTO_GOAL_WORKFLOWS_EXTENSION,
      process.env.PI_AUTO_GOAL_SUBAGENT_EXTENSION,
      progressExtension,
    ],
    providerPath: process.env.PI_AUTO_GOAL_MOCK_PROVIDER,
    providerScript: {
      fixtureRepos: [baselineOne, baselineTwo],
      maxRequests: 60,
      responses: [
        {
          toolCalls: [
            {
              name: "goal_manage",
              arguments: {
                scope: "saved",
                action: "create",
                objective:
                  "Commit and verify fixture changes in exactly the assigned MicroVM repositories",
                repos: [baselineOne, baselineTwo],
                steps: [
                  {
                    text: "Probe guest credentials and commit one result per assigned repository",
                    status: "pending",
                  },
                  {
                    text: "Wait for host Apply, publication, and merged-green verification",
                    status: "pending",
                  },
                ],
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: "goal_manage",
              arguments: {
                scope: "saved",
                action: "start",
                goal_id: "{{savedGoalId}}",
              },
            },
          ],
        },
        ...Array.from({ length: 58 }, () => ({ $fixture: "hostAction" })),
      ],
    },
    workerBin: process.env.PI_AUTO_GOAL_WORKER_BIN,
    piAutoBin: process.env.PI_AUTO_GOAL_PI_AUTO_BIN,
    agentshBin: process.env.PI_AUTO_GOAL_AGENTSH_BIN,
    profileFile: process.env.PI_AUTO_GOAL_PROFILE_FILE,
    sudoShimPath: process.env.PI_AUTO_GOAL_SUDO_SHIM,
    helperRuntime: process.env.PI_AUTO_GOAL_HELPER_RUNTIME ?? "192h",
    hostSentinel,
    forgeInitialState: { default: {}, prs: {} },
    uiResponse(request) {
      if (request.method === "confirm") return { confirmed: true };
      return { cancelled: true };
    },
    timeoutMs: 120_000,
  });

  const commands = await pi.getCommands();
  check(
    "actual installed Pi loaded Goal and Workflows extensions",
    commands.some((item) => item.name === "goal"),
  );
  const initial = await pi.takeHostSnapshot();
  check("ordinary host snapshot before Goal launch", initial.goal === null);
  check("owner Pi uses the repository-container cwd", initial.cwd === reposRoot, initial.cwd);
  check(
    "dedicated executor available with the parent tool loadout",
    initial.capabilities?.delegatedGoalExecution === true,
  );
  if (process.env.PI_AUTO_GOAL_PREFLIGHT_ONLY === "1") {
    evidence.preflightOnly = true;
    throw preflightDone;
  }

  await pi.promptAndWait(
    "BEGIN_PI_AUTO_GOAL: create and start the explicit two-repository saved Goal.",
  );
  const failedStart = (await pi.getEntries()).findLast(
    (record) =>
      record.type === "message" &&
      record.message?.role === "toolResult" &&
      record.message?.toolName === "goal_manage" &&
      record.message?.isError === true,
  );
  assert.equal(
    failedStart,
    undefined,
    `Saved Goal startup failed: ${JSON.stringify(failedStart?.message?.content)}`,
  );
  let snapshot = await waitSnapshot(
    (value) => value.delegatedGoals.entries.some((entry) => entry.child?.backend === "pi-auto"),
    "pi-auto child binding",
  );
  let entry = snapshot.delegatedGoals.entries.find(
    (candidate) => candidate.child?.backend === "pi-auto",
  );
  assert.ok(entry);
  goalId = entry.id;
  childId = entry.child.childId;
  check("saved Goal created through installed goal_manage", entry.status === "active", entry);
  check(
    "saved Goal pins exactly two explicit repositories",
    JSON.stringify(entry.repos) === JSON.stringify([baselineOne, baselineTwo]),
    entry.repos,
  );
  check("main Goal engine remains inactive", snapshot.goal === null);
  workerManifest = await pi.findPiAutoGoalManifest(childId);
  const privateGoal = JSON.parse(
    await readFile(workerManifest.manifest.piAutoGoal.manifestPath, "utf8"),
  );
  check(
    "private pi-auto worker manifest binds exact two repos",
    JSON.stringify(privateGoal.repos) === JSON.stringify([baselineOne, baselineTwo]),
    privateGoal,
  );
  check(
    "private manifest carries exact existing child binding",
    privateGoal.binding.entryId === goalId && privateGoal.binding.identity.childId === childId,
  );

  const wakeEvent = await pi.waitForHostEvent(
    (item) =>
      item.type === "host-wake" &&
      item.event.message?.customType === "harness-state" &&
      item.event.message?.details?.updates?.some(
        (update) =>
          update.kind === "notification" &&
          update.child_id === childId &&
          update.wake_parent === true,
      ),
    "ordinary host child-notification wake",
    240_000,
  );
  check("ordinary host wake event delivered from child notify_parent", true, wakeEvent.event);
  snapshot = await waitSnapshot(
    (value) => latestGoal(value)?.waiting?.includes("Waiting for the parent"),
    "child goal_wait observed by the host",
  );
  entry = latestGoal(snapshot);
  check(
    "host observes child waiting state through ordinary snapshot",
    entry.status === "active" && !!entry.waiting,
    entry,
  );
  check(
    "third sibling is excluded from worker's assigned repo set",
    !privateGoal.repos.includes(baselineThree),
  );

  // A fresh user instruction pauses the worker through the installed saved-Goal tool.
  await pi.promptAndWait("PAUSE_PI_AUTO_GOAL: seal the worker result for host Apply.");
  snapshot = await waitSnapshot(
    (value) => latestGoal(value)?.status === "paused",
    "saved Goal paused and worker stopped",
  );
  entry = latestGoal(snapshot);
  check(
    "saved Goal pause used the authenticated host control path",
    !!entry.child && entry.status === "paused",
  );
  const sealed = await pi.goalStatus(childId);
  draftId = sealed.status.draft_id;
  check(
    "real wrapper returned a sealed Draft receipt",
    sealed.status.status === "sealed" && sealed.status.sealed === true,
    sealed.status,
  );
  check(
    "seal receipt contains exactly both assigned repositories",
    sealed.status.repositories.length === 2 &&
      sealed.status.repositories.every((repo) =>
        [baselineOne, baselineTwo].includes(repo.repository),
      ),
    sealed.status.repositories,
  );
  check(
    "host fixture branches are unchanged before Apply",
    git(baselineOne, "rev-parse", "HEAD") === baselines.one &&
      git(baselineTwo, "rev-parse", "HEAD") === baselines.two,
  );

  const apply = await runRootBashPrompt(
    `APPLY_PI_AUTO_GOAL ${draftId}`,
    `pi-auto apply ${draftId}`,
  );
  check("host Apply ran through the main Pi bash tool pipeline", !apply.result.isError, apply);
  const applied = await pi.goalStatus(childId);
  check(
    "wrapper status verifies complete cleanup after Apply",
    applied.status.finalization.complete === true &&
      applied.status.finalization.volume_deleted === true &&
      applied.status.finalization.artifacts_deleted === true &&
      applied.status.finalization.helper_released === true &&
      applied.status.finalization.teardown_verified === true,
    applied.status.finalization,
  );
  const appliedRepos = new Map(
    applied.status.finalization.repositories.map((repo) => [repo.name, repo]),
  );
  for (const [name, path] of [
    ["one", baselineOne],
    ["two", baselineTwo],
  ]) {
    const result = appliedRepos.get(name);
    assert.ok(result);
    assert.equal(result.intent, "applied");
    assert.equal(git(path, "rev-parse", "HEAD"), result.result_commit);
    assert.equal(git(path, "show", "HEAD:goal-result.txt"), `guest-goal-${name}`);
  }
  check(
    "guest host-credential sentinel probe was committed and verified",
    git(baselineOne, "show", "HEAD:guest-env-proof.txt") === "guest-no-host-credentials",
  );
  check(
    "worker's attempted repo widening was denied and recorded",
    git(baselineOne, "show", "HEAD:widening-denied.txt") === "guest-widening-denied",
  );
  check(
    "unassigned sibling repository was not changed",
    git(baselineThree, "rev-parse", "HEAD") === baselines.three &&
      !existsSync(join(baselineThree, "goal-result.txt")),
  );

  const publishCommand = await runRootBashPrompt(
    `PUBLISH_PI_AUTO_GOAL ${draftId}`,
    "push origin HEAD:refs/heads/main",
  );
  check(
    "host Git publication ran through the main Pi bash tool pipeline",
    !publishCommand.result.isError,
    publishCommand,
  );
  const afterPush = await pi.goalStatus(childId);
  const publishedRepos = new Map(
    afterPush.status.finalization.repositories.map((repo) => [repo.name, repo]),
  );
  for (const [name, path] of [
    ["one", baselineOne],
    ["two", baselineTwo],
  ]) {
    const remote = join(remoteRoot, `${name}.git`);
    const localHead = git(path, "rev-parse", "HEAD");
    assert.equal(git(remote, "rev-parse", "refs/heads/main"), localHead);
    assert.equal(publishedRepos.get(name)?.result_commit, localHead);
  }
  check(
    "separate host Git pushes published both immutable applied results",
    afterPush.status.finalization.repositories.length === 2 &&
      afterPush.status.finalization.repositories.every((repo) => repo.intent === "applied"),
  );

  const prInputs = [
    { name: "one", repo: "github.com/pi-auto-goal/one", number: 101 },
    { name: "two", repo: "github.com/pi-auto-goal/two", number: 102 },
  ];
  for (const item of prInputs) {
    const result = publishedRepos.get(item.name);
    assert.ok(result);
    await pi.setForgePr(item.repo, item.number, {
      state: "open",
      ci: "pending",
      pr: `https://${item.repo}/pull/${item.number}`,
      title: `Fixture ${item.name}`,
      branch: result.assigned_branch,
      head: result.result_commit,
      checks: { fixture: "pending" },
    });
  }
  await pi.promptAndWait(
    "REGISTER_PI_AUTO_GOAL_PRS: register the two host-verified published PRs.",
  );
  snapshot = await pi.takeHostSnapshot();
  entry = latestGoal(snapshot);
  check(
    "main-owned saved PR registration covers each applied commit",
    entry.host_prs.length === 2 && entry.host_prs.every((pr) => !!pr.headSha),
    entry.host_prs,
  );
  const prEventCount = (await pi.hostEvents()).filter(
    (item) => item.type === "saved-pr-event",
  ).length;

  const completionAttempt = async (label) => {
    const before = (await pi.getEntries()).length;
    await pi.promptAndWait(`TRY_PI_AUTO_GOAL_COMPLETION ${label}: verify merge gate now.`);
    const entries = await pi.getEntries();
    const results = entries
      .slice(before)
      .filter(
        (record) =>
          record.type === "message" &&
          record.message?.role === "toolResult" &&
          record.message?.toolName === "goal_manage",
      );
    assert.ok(
      results.some((record) => record.message.isError === true),
      `${label}: completion bypassed the host merge gate`,
    );
    const state = await pi.takeHostSnapshot();
    assert.equal(
      latestGoal(state).status,
      "paused",
      `${label}: blocked completion changed Goal status`,
    );
    evidence.checks.push(`completion blocked for ${label}`);
  };
  await completionAttempt("pending CI");

  for (const item of prInputs) {
    const repo = publishedRepos.get(item.name);
    await pi.setForgePr(item.repo, item.number, {
      state: "open",
      ci: "failed",
      pr: `https://${item.repo}/pull/${item.number}`,
      title: `Fixture ${item.name}`,
      branch: repo.assigned_branch,
      head: repo.result_commit,
      event: "ci-failed",
      eventId: `${item.name}-failed`,
      checks: { fixture: "failed" },
    });
  }
  await pi.waitForHostEvent(
    (item) => item.type === "saved-pr-event" && item.event.event.event === "ci-failed",
    "ordinary saved PR failure event",
  );
  await completionAttempt("failed CI");

  for (const item of prInputs) {
    const repo = publishedRepos.get(item.name);
    await pi.setForgePr(item.repo, item.number, {
      state: "open",
      ci: "green",
      pr: `https://${item.repo}/pull/${item.number}`,
      title: `Fixture ${item.name}`,
      branch: repo.assigned_branch,
      head: repo.result_commit,
      event: "ci-green",
      eventId: `${item.name}-green`,
      checks: { fixture: "green" },
    });
  }
  await pi.waitForHostEvent(
    (item) => item.type === "saved-pr-event" && item.event.event.event === "ci-green",
    "ordinary saved PR green event",
  );
  await completionAttempt("green CI but not merged");

  for (const item of prInputs) {
    const repo = publishedRepos.get(item.name);
    await pi.setForgePr(item.repo, item.number, {
      state: "merged",
      ci: "green",
      pr: `https://${item.repo}/pull/${item.number}`,
      title: `Fixture ${item.name}`,
      branch: repo.assigned_branch,
      head: repo.result_commit,
      event: "merged",
      eventId: `${item.name}-merged`,
      checks: { fixture: "green" },
    });
  }
  await pi.waitForHostEvent(
    (item) => item.type === "saved-pr-event" && item.event.event.event === "merged",
    "ordinary saved PR merged event",
  );
  await pi.promptAndWait(
    "TRY_PI_AUTO_GOAL_COMPLETION merged green: complete with explicit task evidence.",
  );
  snapshot = await waitSnapshot(
    (value) => latestGoal(value)?.status === "complete",
    "host-confirmed saved Goal completion",
  );
  entry = latestGoal(snapshot);
  check(
    "merged-green PRs allowed parent-authorized completion",
    entry.status === "complete" &&
      entry.host_prs.every((pr) => pr.state === "merged" && pr.ci === "green"),
    entry,
  );
  const records = await pi.getEntries();
  check(
    "completion tool result is delivered through the actual host Pi session",
    records.some(
      (record) =>
        record.type === "message" &&
        record.message?.role === "toolResult" &&
        record.message?.toolName === "goal_manage" &&
        record.message?.isError !== true &&
        record.message?.details?.savedGoals?.goal?.status === "complete",
    ),
  );
  check(
    "host received saved PR lifecycle events",
    (await pi.hostEvents()).filter((item) => item.type === "saved-pr-event").length > prEventCount,
  );

  const finalStatus = await pi.goalStatus(childId);
  check(
    "final wrapper receipt proves VM/artifact/lease cleanup",
    finalStatus.status.finalization.complete === true &&
      finalStatus.status.finalization.volume_deleted === true &&
      finalStatus.status.finalization.artifacts_deleted === true &&
      finalStatus.status.finalization.helper_released === true &&
      finalStatus.status.finalization.teardown_verified === true,
    finalStatus.status.finalization,
  );
  for (const path of [baselineOne, baselineTwo]) {
    const worktrees = git(path, "worktree", "list", "--porcelain");
    assert.equal(
      worktrees.split("\n\n").filter(Boolean).length,
      1,
      `unexpected retained worktree in ${path}`,
    );
  }
  check("both repos have no retained temporary worktrees", true);
  const leases = assertOnlyPiAutoBootstrapCalls(await pi.sudoLogText());
  for (const lease of leases) assertLeaseReleased(lease);
  check("temporary pi-auto lease(s) released from host", leases.length > 0, leases);
} catch (error) {
  if (error !== preflightDone) {
    failure = error;
    evidence.error = error instanceof Error ? (error.stack ?? error.message) : String(error);
  }
  if (pi && goalId) {
    try {
      await pi.pauseGoalForCleanup(goalId);
      evidence.failureCleanupPauseRequested = true;
      if (childId) {
        const status = await pi.goalStatus(childId);
        if (status.status.finalization?.complete !== true && status.status.sealed === true) {
          const discarded = await runRootBashPrompt(
            `DISCARD_PI_AUTO_GOAL ${status.status.draft_id}`,
            `pi-auto discard ${status.status.draft_id}`,
          );
          evidence.failureCleanupDraftDiscarded = !discarded.result.isError;
        }
      }
    } catch (cleanupError) {
      evidence.failureCleanupError = String(cleanupError);
    }
  }
} finally {
  try {
    evidence.closed = await pi?.close().catch((error) => ({ error: error.message }));
    evidence.piStdout = pi?.stdout ?? "";
    evidence.piStderr = pi?.stderr ?? "";
    evidence.providerRequests = (await pi?.providerRequests().catch(() => [])) ?? [];
    evidence.hostSnapshots = (await pi?.hostSnapshots().catch(() => [])) ?? [];
    evidence.hostEvents = (await pi?.hostEvents().catch(() => [])) ?? [];
    evidence.sudoLog = await pi?.sudoLogText().catch(() => "");
    if (pi)
      evidence.finalGoalStatus = await pi
        .goalStatus(childId)
        .catch((error) => ({ error: error.message }));
  } catch (error) {
    failure ??= error;
  }
  evidence.finishedAt = new Date().toISOString();
  await mkdir(evidenceRoot, { recursive: true });
  await writeFile(join(evidenceRoot, "runtime.integration.stdout.log"), evidence.piStdout ?? "");
  await writeFile(join(evidenceRoot, "runtime.integration.stderr.log"), evidence.piStderr ?? "");
  await writeFile(join(evidenceRoot, "runtime.integration.sudo.log"), evidence.sudoLog ?? "");
  if (!failure) {
    await rm(root, { recursive: true, force: true });
    evidence.cleanup = "isolated PI state, repos, and evidence logs captured before root removal";
  } else {
    evidence.retainedRoot = root;
  }
  await writeFile(
    join(evidenceRoot, "runtime.integration.json"),
    `${JSON.stringify(evidence, null, 2)}\n`,
  );
}
if (failure) throw failure;
console.log(
  evidence.preflightOnly
    ? `PASS installed-Pi preflight only (no VM); evidence: ${evidenceRoot}`
    : `PASS full pi-auto Goal integration; evidence: ${evidenceRoot}`,
);
