import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [root, paseoStore, port] = process.argv.slice(2);
assert(root && paseoStore && port);
const clientModule = await import(
  pathToFileURL(join(paseoStore, "packages/client/dist/daemon-client.js")).href
);
const { DaemonClient } = clientModule;
const url = `ws://127.0.0.1:${port}/ws`;
const releaseRoot = join(root, "releases");
const result = { live: [], reconnect: [], resume: [], reap: [], history: [] };
const importedAgents = new Map();
const releasedAttempts = new Set();
const recordedLiveAttempts = new Set();
const paneCaptureTimes = new Map();
const observationKeys = new Set();
const firstSeen = new Map();
const reapedGroupsChecked = new Set();
let profileRoot;

async function waitForProfileRoot() {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const entries = await readdir(root, { withFileTypes: true });
    const candidate = entries.find((entry) => entry.isDirectory() && /^pf-/.test(entry.name));
    if (candidate) {
      profileRoot = join(root, candidate.name);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Private Pi profile fixture did not start");
}

async function connectedClient() {
  const client = new DaemonClient({
    url,
    appVersion: "0.1.110",
    clientId: `clid_private_paseo_e2e_${randomUUID().replaceAll("-", "")}`,
  });
  await client.connect();
  return client;
}

async function sessionOwner(profile, groupOwner) {
  for (const entry of await readdir(profile, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(profile, entry.name);
    const sessionFile = join(directory, "session.jsonl");
    const mapFile = join(directory, "home/.pi/paseo-bridge/agents.json");
    if (!existsSync(sessionFile) || !existsSync(mapFile)) continue;
    const header = JSON.parse((await readFile(sessionFile, "utf8")).split("\n", 1)[0]);
    if (header.id !== groupOwner) continue;
    const map = JSON.parse(await readFile(mapFile, "utf8"));
    return { directory, sessionFile, parentAgentId: map[resolve(sessionFile)] };
  }
}

async function groups() {
  if (!profileRoot) return [];
  const output = [];
  for (const entry of await readdir(profileRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(profileRoot, entry.name);
    const groupDirectory = join(directory, "worker-state/groups");
    if (!existsSync(groupDirectory)) continue;
    const parentSessionFile = join(directory, "session.jsonl");
    const hasPersistedSession = existsSync(parentSessionFile);
    for (const file of await readdir(groupDirectory)) {
      if (!file.endsWith(".json")) continue;
      const group = JSON.parse(await readFile(join(groupDirectory, file), "utf8"));
      const owner = hasPersistedSession ? await sessionOwner(profileRoot, group.owner) : undefined;
      output.push({ directory, group, owner, hasPersistedSession });
    }
  }
  return output;
}

async function capturePane(child) {
  const key = `${child.taskId}-${child.childId}`;
  const previous = paneCaptureTimes.get(key) ?? 0;
  if (Date.now() - previous < 3000) return;
  paneCaptureTimes.set(key, Date.now());
  const launchPaneFile = join(child.directory, "launch-pane.json");
  if (!existsSync(launchPaneFile)) return;
  const pane = JSON.parse(await readFile(launchPaneFile, "utf8"));
  let captured = spawnSync(
    "tmux",
    ["-S", pane.socketPath, "capture-pane", "-p", "-t", pane.paneId, "-S", "-200"],
    { encoding: "utf8", timeout: 3000 },
  );
  if (captured.status === 0 && !captured.stdout?.trim())
    captured = spawnSync(
      "tmux",
      ["-S", pane.socketPath, "capture-pane", "-p", "-a", "-t", pane.paneId, "-S", "-200"],
      { encoding: "utf8", timeout: 3000 },
    );
  const directory = join(root, "worker-captures");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (captured.status !== 0) {
    await writeFile(
      join(directory, `${key}.error.txt`),
      `${captured.error?.message ?? captured.stderr ?? `status=${captured.status}`}\n`,
      { mode: 0o600 },
    );
    return;
  }
  await writeFile(join(directory, `${key}.txt`), captured.stdout ?? "", { mode: 0o600 });
}

async function socketLive(sessionFile) {
  const path = join(dirname(sessionFile), "control.sock");
  if (!existsSync(path)) return false;
  const socket = connect(path);
  try {
    await new Promise((resolve, reject) => {
      socket.setTimeout(1000, () => reject(new Error("control socket timeout")));
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    return true;
  } catch {
    return false;
  } finally {
    socket.destroy();
  }
}

async function recordChildBridgeAgent(child, parentAgentId, ownerDirectory) {
  const sessionFile = resolve(join(child.directory, "session.jsonl"));
  const mapFiles = [
    join(child.directory, "home/.pi/paseo-bridge/agents.json"),
    join(ownerDirectory, "home/.pi/paseo-bridge/agents.json"),
  ];
  const key = `${parentAgentId}:${child.taskId}`;
  const rows = importedAgents.get(key) ?? new Map();
  for (const mapFile of mapFiles) {
    if (!existsSync(mapFile)) continue;
    const map = JSON.parse(await readFile(mapFile, "utf8"));
    const agentId = map[sessionFile];
    if (typeof agentId === "string")
      rows.set(agentId, { agentId, childId: child.childId, attempt: child.attempt });
  }
  if (rows.size) importedAgents.set(key, rows);
}

async function snapshot(client, parentAgentId) {
  const providerPayload = await client.listProviderSubagents(parentAgentId);
  return { providers: providerPayload.subagents };
}

function counts(state, parentAgentId, taskId) {
  const imported = importedAgents.get(`${parentAgentId}:${taskId}`);
  const workAgents = imported ? [...imported.values()] : [];
  const providers = state.providers.filter(
    (provider) => provider.parentAgentId === parentAgentId && provider.id === taskId,
  );
  const visibleTaskRows = providers.length + (providers.length ? 0 : workAgents.length);
  return { workAgents, providers, visibleTaskRows };
}

async function observe(task, parentAgentId, found, error) {
  const row = {
    profile: task.profile,
    taskId: task.taskId,
    childId: task.childId,
    attempt: task.attempt,
    parentAgentId,
    workAgents: found.workAgents.length,
    workAgentIds: found.workAgents.map((agent) => agent.agentId),
    providerRows: found.providers.length,
    providerStatuses: found.providers.map((provider) => provider.status),
    ...(error ? { error } : {}),
  };
  const key = JSON.stringify(row);
  if (observationKeys.has(key)) return;
  observationKeys.add(key);
  await appendFile(join(root, "paseo-probe-observations.jsonl"), `${key}\n`, { mode: 0o600 });
}

function assertTranscriptItemsOnce(timeline, taskId) {
  const seen = new Set();
  for (const row of timeline.rows) {
    const item = row.item ?? {};
    const identity =
      typeof item.messageId === "string"
        ? `message:${item.messageId}`
        : typeof item.callId === "string"
          ? `tool:${item.callId}`
          : `seq:${row.seq}`;
    assert(!seen.has(identity), `duplicate transcript prefix item ${identity} for ${taskId}`);
    seen.add(identity);
  }
  return seen.size;
}

function expectedProviderStatus(status) {
  if (["pending", "launching", "running", "waiting"].includes(status)) return "running";
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if (["cancelled", "skipped"].includes(status)) return "canceled";
  if (["lost", "unknown"].includes(status)) return "failed";
}

async function inspectLive(task, owner, client) {
  const state = await snapshot(client, owner.parentAgentId);
  const found = counts(state, owner.parentAgentId, task.taskId);
  if (
    !found.workAgents.some(
      (agent) => agent.childId === task.childId && agent.attempt === task.attempt,
    ) ||
    !found.providers.length
  )
    return undefined;
  assert.equal(found.providers.length, 1, `provider rows for ${task.taskId}`);
  assert.equal(found.visibleTaskRows, 1, `combined native rows for ${task.taskId}`);
  const expectedStatus = expectedProviderStatus(task.state);
  if (expectedStatus && found.providers[0].status !== expectedStatus) return undefined;
  const timeline = await client.fetchProviderSubagentTimeline(owner.parentAgentId, task.taskId, {
    direction: "tail",
    limit: 100,
  });
  if (!timeline.rows.length) return undefined;
  const uniqueTimelineItems = assertTranscriptItemsOnce(timeline, task.taskId);
  const recordKey = `${task.profile}:${task.taskId}:${task.childId}:${task.attempt}`;
  if (recordedLiveAttempts.has(recordKey)) {
    const prior = result.live.find(
      (row) =>
        row.profile === task.profile && row.taskId === task.taskId && row.childId === task.childId,
    );
    if (prior) {
      prior.workAgents = found.workAgents.length;
      prior.workAgentIds = found.workAgents.map((agent) => agent.agentId);
    }
    return found;
  }
  recordedLiveAttempts.add(recordKey);
  const attempt = { taskId: task.taskId, childId: task.childId, attempt: task.attempt };
  const live = {
    profile: task.profile,
    ...attempt,
    workAgents: found.workAgents.length,
    workAgentIds: found.workAgents.map((agent) => agent.agentId),
    providerRows: found.providers.length,
    combinedRows: found.visibleTaskRows,
    sourceStatus: task.state,
    status: found.providers[0].status,
    timelineRows: timeline.rows.length,
    uniqueTimelineItems,
  };
  result.live.push(live);
  if (task.attempt > 1) result.resume.push(live);
  const reconnected = await connectedClient();
  try {
    const afterReconnect = await snapshot(reconnected, owner.parentAgentId);
    const reopened = counts(afterReconnect, owner.parentAgentId, task.taskId);
    assert.equal(reopened.providers.length, 1);
    assert.equal(reopened.visibleTaskRows, 1);
    const reopenedTimeline = await reconnected.fetchProviderSubagentTimeline(
      owner.parentAgentId,
      task.taskId,
      { direction: "tail", limit: 100 },
    );
    assert(reopenedTimeline.rows.length > 0);
    const reconnectUniqueItems = assertTranscriptItemsOnce(reopenedTimeline, task.taskId);
    result.reconnect.push({
      taskId: task.taskId,
      workAgents: reopened.workAgents.length,
      providerRows: reopened.providers.length,
      combinedRows: reopened.visibleTaskRows,
      status: reopened.providers[0].status,
      timelineRows: reopenedTimeline.rows.length,
      uniqueTimelineItems: reconnectUniqueItems,
    });
  } finally {
    await reconnected.close();
  }
  return found;
}

async function inspectReapedGroup(entry, client) {
  const parentAgentId = entry.owner?.parentAgentId;
  if (!parentAgentId || reapedGroupsChecked.has(entry.group.id)) return;
  const children = entry.group.children.filter((child) => child.reaped === true);
  if (!children.length) return;
  const siblingGroups = await groups();
  const hasNewerUnreapedAttempt = children.some((child) =>
    siblingGroups.some(
      (sibling) =>
        sibling.directory === entry.directory &&
        sibling.group.children.some(
          (candidate) =>
            candidate.taskId === child.taskId &&
            candidate.attempt > child.attempt &&
            candidate.reaped !== true,
        ),
    ),
  );
  if (hasNewerUnreapedAttempt) return;
  for (const child of children) {
    await recordChildBridgeAgent(child, parentAgentId, entry.directory);
    let state;
    let found;
    const deadline = Date.now() + 30_000;
    do {
      state = await snapshot(client, parentAgentId);
      found = counts(state, parentAgentId, child.taskId);
      const expectedStatus = expectedProviderStatus(child.state);
      if (
        found.providers.length === 1 &&
        found.providers[0].status !== "running" &&
        (!expectedStatus || found.providers[0].status === expectedStatus)
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    } while (Date.now() < deadline);
    assert.equal(found.providers.length, 1, `reaped provider rows for ${child.taskId}`);
    assert.equal(found.visibleTaskRows, 1, `reaped combined rows for ${child.taskId}`);
    assert.notEqual(found.providers[0].status, "running", `stale running row for ${child.taskId}`);
    const timeline = await client.fetchProviderSubagentTimeline(parentAgentId, child.taskId, {
      direction: "tail",
      limit: 100,
    });
    assert(timeline.rows.length > 0, `reaped transcript for ${child.taskId} is empty`);
    const uniqueTimelineItems = assertTranscriptItemsOnce(timeline, child.taskId);
    result.reap.push({
      profile: basename(entry.directory),
      groupId: entry.group.id,
      parentAgentId,
      taskId: child.taskId,
      childId: child.childId,
      attempt: child.attempt,
      workAgents: found.workAgents.length,
      providerRows: found.providers.length,
      combinedRows: found.visibleTaskRows,
      status: found.providers[0].status,
      timelineRows: timeline.rows.length,
      uniqueTimelineItems,
      reaped: true,
      ownerAlive: true,
    });
    const historyClient = await connectedClient();
    try {
      const historyState = await snapshot(historyClient, parentAgentId);
      const historyCounts = counts(historyState, parentAgentId, child.taskId);
      assert.equal(historyCounts.providers.length, 1, `history provider rows for ${child.taskId}`);
      assert.equal(historyCounts.visibleTaskRows, 1, `history combined rows for ${child.taskId}`);
      assert.equal(historyCounts.providers[0].status, found.providers[0].status);
      const historyTimeline = await historyClient.fetchProviderSubagentTimeline(
        parentAgentId,
        child.taskId,
        { direction: "tail", limit: 100 },
      );
      assert(historyTimeline.rows.length > 0, `history transcript for ${child.taskId} is empty`);
      const historyUniqueItems = assertTranscriptItemsOnce(historyTimeline, child.taskId);
      result.history.push({
        groupId: entry.group.id,
        taskId: child.taskId,
        attempt: child.attempt,
        workAgents: historyCounts.workAgents.length,
        providerRows: historyCounts.providers.length,
        combinedRows: historyCounts.visibleTaskRows,
        status: historyCounts.providers[0].status,
        timelineRows: historyTimeline.rows.length,
        uniqueTimelineItems: historyUniqueItems,
        reconnectedAfterReap: true,
        ownerAlive: true,
      });
    } finally {
      await historyClient.close();
    }
  }
  await writeFile(
    join(releaseRoot, `history-${entry.group.id}`),
    "PASEO terminal status and history replay confirmed\n",
    { mode: 0o600 },
  );
  reapedGroupsChecked.add(entry.group.id);
}

await waitForProfileRoot();
const client = await connectedClient();
try {
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    const foundTasks = new Set();
    for (const entry of await groups()) {
      await inspectReapedGroup(entry, client);
      for (const child of entry.group.children) {
        const task = { ...child, profile: basename(entry.directory) };
        const attemptKey = `${child.taskId}-${child.childId}`;
        firstSeen.set(attemptKey, firstSeen.get(attemptKey) ?? Date.now());
        await capturePane(child);
        const releaseFile = join(releaseRoot, `${child.taskId}-${child.childId}`);
        const alreadyReleased = releasedAttempts.has(releaseFile);
        if (!entry.hasPersistedSession) {
          if (!alreadyReleased) {
            await writeFile(releaseFile, "not a persistent PASEO owner\n", { mode: 0o600 });
            releasedAttempts.add(releaseFile);
          }
          continue;
        }
        if (
          !entry.owner?.parentAgentId ||
          !(await socketLive(join(child.directory, "session.jsonl")))
        )
          continue;
        await recordChildBridgeAgent(child, entry.owner.parentAgentId, entry.directory);
        const state = await snapshot(client, entry.owner.parentAgentId);
        const existing = counts(state, entry.owner.parentAgentId, child.taskId);
        await observe(task, entry.owner.parentAgentId, existing);
        let live;
        try {
          live = await inspectLive(task, entry.owner, client);
        } catch (error) {
          await observe(task, entry.owner.parentAgentId, existing, String(error));
        }
        if (!live) {
          if (!alreadyReleased && existing.providers.length === 1) {
            await writeFile(releaseFile, "PASEO rows observed; waiting for child transcript\n", {
              mode: 0o600,
            });
            releasedAttempts.add(releaseFile);
          } else if (!alreadyReleased && Date.now() - firstSeen.get(attemptKey) > 45_000) {
            await writeFile(releaseFile, "private PASEO view observation timed out\n", {
              mode: 0o600,
            });
            releasedAttempts.add(releaseFile);
          }
          continue;
        }
        foundTasks.add(`${Boolean(child.spec.assignedGoal)}:${child.taskId}`);
        await writeFile(releaseFile, "PASEO rows and timeline observed\n", { mode: 0o600 });
        releasedAttempts.add(releaseFile);
      }
    }
    if (existsSync(join(root, "exit"))) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  assert(result.live.some((row) => row.profile === "goal-own"));
  assert(result.live.some((row) => row.profile === "subagent-provider"));
  assert(result.reconnect.length > 0);
  assert(result.resume.length > 0);
  assert(result.reap.some((row) => row.reaped && row.providerRows === 1 && row.timelineRows > 0));
  assert(result.history.some((row) => row.providerRows === 1 && row.timelineRows > 0));
} catch (error) {
  result.error = error instanceof Error ? error.message : String(error);
} finally {
  await client.close();
}

await writeFile(join(root, "paseo-native-view.json"), `${JSON.stringify(result, null, 2)}\n`, {
  mode: 0o600,
});
console.log(JSON.stringify(result, null, 2));
if (result.error) {
  console.error(result.error);
  process.exitCode = 1;
}
