// Executed under flock by TaskwarriorGoalBackend. No taskrc or personal TASKDATA is inherited.
import { execFile } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { readFileSync } from "node:fs";
import { validHumanForgetReceipt } from "./goal-recovery-receipts.ts";
import { processOwnerIsLive } from "../shared/process-owner.ts";
import { appendQuestionHistory } from "../shared/goal-question-history.ts";
import { masterStatus, subGoalTree, WAITING_FOR_SUBGOALS } from "./goal-subgoals.ts";

const input = JSON.parse(readFileSync(0, "utf8"));
const udas = {
  pisession: "string",
  pientry: "string",
  piregistry: "numeric",
  piorder: "numeric",
  pibrief: "string",
  pirepos: "string",
  pibudget: "numeric",
  piauto: "string",
  piissue: "string",
  piparent: "string",
  piprs: "string",
  pistory: "string",
  pistatus: "string",
  piintent: "string",
  pirunid: "string",
  pirunowner: "string",
  piauthorized: "string",
  pirecovery: "string",
};
function task(args, stdin) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      input.binary,
      [
        "rc:/dev/null",
        `rc.data.location=${input.taskData}`,
        "rc.confirmation=off",
        "rc.recurrence=off",
        "rc.hooks=off",
        "rc.json.array=on",
        "rc.verbose=nothing",
        ...Object.entries(udas).map(([name, type]) => `rc.uda.${name}.type=${type}`),
        ...args,
      ],
      {
        stdio: "pipe",
        encoding: "utf8",
        timeout: 10000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, TASKRC: "/dev/null", TASKDATA: input.taskData },
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin.on("error", reject);
    child.stdin.end(stdin);
  });
}
const parse = (value, fallback) => (value ? JSON.parse(value) : fallback);
let sessionTasks = [];
let ownerRead = false;
const originals = new Map();
const normalized = (item) =>
  Object.fromEntries(
    Object.entries(item).filter(([, value]) => value !== "" && value !== undefined),
  );
const changed = (item) => !isDeepStrictEqual(normalized(item), originals.get(item.uuid));
async function tasks() {
  const id = input.goalId ?? input.id ?? input.request?.expectedGoalId;
  ownerRead =
    !id ||
    (input.action === "edit" &&
      (input.change.depends !== undefined || input.change.parent != null));
  // A coordinator reads its saved Goal with every parented Goal in one export.
  const subtree = input.action === "saved-goal";
  const filter = subtree
    ? ["(", `uuid:${id}`, "or", "piparent.any:", ")"]
    : [ownerRead ? `pisession:${input.session}` : id];
  sessionTasks = JSON.parse(await task([...filter, "export"]))
    .filter((item) => (input.goalId ? item.pisession : item.pisession === input.session))
    .sort((a, b) => a.piorder - b.piorder);
  if (subtree) {
    const owner = sessionTasks.find((item) => item.uuid === id)?.pisession;
    sessionTasks = sessionTasks.filter((item) => item.pisession === owner);
  }
  for (const item of sessionTasks) originals.set(item.uuid, structuredClone(normalized(item)));
  return sessionTasks;
}
const hasQueuedGoals = () => sessionTasks.some((item) => item.piauthorized && !item.pirunid);
const revision = (items) => Math.max(0, ...items.map((item) => item.piregistry ?? 0));
const orderedIntents = (intents) => [...intents].sort((a, b) => a.entryId.localeCompare(b.entryId));
const write = async (items) => {
  const writes = items.filter(changed);
  if (writes.length) await task(["import", "-"], JSON.stringify(writes.map(normalized)));
  sessionTasks = [
    ...new Map([...sessionTasks, ...items].map((item) => [item.uuid, item])).values(),
  ];
};
function entry(item) {
  // #1159 removed policyRevision. Goals stored before it still carry the field until saved.
  const { policyRevision: _retired, ...stored } = parse(item.pientry, {});
  return {
    ...stored,
    id: item.uuid,
    text: item.description,
    ...(item.pibrief ? { brief: item.pibrief } : {}),
    tokenBudget: item.pibudget ?? null,
    status: item.pistatus,
    ...(item.piprs ? { prs: JSON.parse(item.piprs) } : {}),
    ...(item.pistory ? { story: JSON.parse(item.pistory) } : {}),
    ...(item.piauthorized ? { waiting: "Waiting for dependencies or schedule" } : {}),
  };
}
function serialize(value, previous, registryRevision, index) {
  const { id, text, brief, tokenBudget, status, prs, story: incomingStory, ...execution } = value;
  let story = incomingStory;
  const launching = parse(previous?.piintent, []).some((intent) =>
    ["goals.start", "goals.resume"].includes(intent.action),
  );
  const retainedStory = parse(previous?.pistory, {});
  if (retainedStory.questionHistory) {
    story ??= { version: 1, timeline: [], activity: [] };
    story.questionHistory = retainedStory.questionHistory;
    story.coverage = {
      ...story.coverage,
      questionHistoryTruncated: retainedStory.coverage?.questionHistoryTruncated ?? false,
    };
  }
  return {
    ...previous,
    ...(status !== "active" && !launching ? { pirunid: "", pirunowner: "" } : {}),
    uuid: id,
    description: text,
    status: status === "complete" ? "completed" : status === "cleared" ? "deleted" : "pending",
    pisession: input.session,
    pientry: JSON.stringify(execution),
    piregistry: registryRevision,
    piorder: index,
    pibrief: brief ?? "",
    pibudget: tokenBudget ?? "",
    pistatus: status,
    piprs: prs ? JSON.stringify(prs) : "",
    pistory: story ? JSON.stringify(story) : "",
  };
}
function owned(items, id) {
  const found = items.find((item) => item.uuid === id);
  if (!found) throw new Error("Goal does not belong to this session");
  return found;
}
function date(value) {
  return value
    ? new Date(
        value.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"),
      ).toISOString()
    : null;
}
async function ready(item) {
  const result = JSON.parse(await task([item.uuid, "+READY", "export"]));
  const scheduled = item.scheduled ? Date.parse(date(item.scheduled)) : 0;
  const depends = management(item).depends;
  const dependencies = depends.length ? JSON.parse(await task([depends.join(","), "export"])) : [];
  return (
    result.length > 0 &&
    scheduled <= Date.now() &&
    depends.every((id) =>
      dependencies.some(
        (dependency) => dependency.uuid === id && dependency.status === "completed",
      ),
    )
  );
}
function management(item) {
  return {
    repos: [...(item.project ? [item.project] : []), ...parse(item.pirepos, []).slice(1)],
    priority: item.priority ?? null,
    depends:
      typeof item.depends === "string"
        ? item.depends.split(",").filter(Boolean)
        : (item.depends ?? []),
    wait: date(item.wait),
    scheduled: date(item.scheduled),
    piAuto: item.piauto === "true",
    linkedIssue: item.piissue ?? null,
    parent: item.piparent,
  };
}
function editManagement(item, change, items, parentItems = items) {
  if (change.parent !== undefined) {
    if (change.parent !== null) {
      const parent = owned(parentItems, change.parent);
      if (recovery(parent).forget.length)
        throw new Error("Parent Goal is not in the saved catalog");
      for (
        let ancestor = parent;
        ancestor;
        ancestor = parentItems.find((task) => task.uuid === ancestor.piparent)
      ) {
        if (ancestor.uuid === item.uuid) throw new Error("Goal parent cycle");
        if (ancestor.pistatus === "complete" && item.pistatus !== "complete")
          throw new Error("A complete Goal cannot take an unfinished subGoal");
      }
    }
    if (change.parent === null) delete item.piparent;
    else item.piparent = change.parent;
  }
  if (change.repos !== undefined) {
    item.pirepos = JSON.stringify(change.repos);
    item.project = change.repos[0] ?? "";
  }
  if (change.depends !== undefined) {
    for (const id of change.depends) {
      owned(items, id);
      if (id === item.uuid) throw new Error("A Goal cannot depend on itself");
    }
    item.depends = change.depends.join(",");
    const edges = new Map(
      items.map((task) => [
        task.uuid,
        typeof task.depends === "string"
          ? task.depends.split(",").filter(Boolean)
          : (task.depends ?? []),
      ]),
    );
    const visiting = new Set(),
      visited = new Set();
    const visit = (id) => {
      if (visiting.has(id)) throw new Error("Goal dependency cycle");
      if (visited.has(id)) return;
      visiting.add(id);
      for (const dependency of edges.get(id) ?? []) visit(dependency);
      visiting.delete(id);
      visited.add(id);
    };
    visit(item.uuid);
  }
  if (change.priority !== undefined) item.priority = change.priority ?? "";
  for (const field of ["wait", "scheduled"]) {
    if (change[field] === null) delete item[field];
    else if (change[field] !== undefined)
      item[field] = new Date(change[field]).toISOString().replace(/[-:]|\.\d{3}/g, "");
  }
  if (change.piAuto !== undefined) item.piauto = String(change.piAuto);
  if (change.linkedIssue !== undefined) item.piissue = change.linkedIssue ?? "";
  item.piauthorized = "";
}
function recovery(item) {
  const value = parse(item.pirecovery, { clear: [], forget: [] });
  if (
    !Array.isArray(value.clear) ||
    !Array.isArray(value.forget) ||
    value.clear.some((receipt) => receipt?.entryId !== item.uuid) ||
    value.forget.some(
      (receipt) =>
        receipt?.entryId !== item.uuid ||
        !validHumanForgetReceipt(receipt, item.pisession, item.piregistry),
    )
  )
    throw new Error("Goal recovery receipt is invalid");
  if (value.forget.length && (item.pistatus !== "cleared" || item.status !== "deleted"))
    throw new Error("Forgotten Goal is not cleared in Taskwarrior");
  return value;
}
function catalog(items) {
  const receipts = items.map(recovery);
  const clearRecoveryReceipts = receipts.flatMap((value) => value.clear);
  const humanForgetReceipts = receipts.flatMap((value) => value.forget);
  return {
    version: 1,
    revision: revision(items),
    entries: items.filter((_, index) => !receipts[index].forget.length).map(entry),
    ...(clearRecoveryReceipts.length ? { clearRecoveryReceipts } : {}),
    ...(humanForgetReceipts.length ? { humanForgetReceipts } : {}),
  };
}
function subGoals(items) {
  const children = items.filter((item) => item.piparent && !recovery(item).forget.length);
  const parents = new Map(children.map((item) => [item.uuid, item.piparent]));
  return subGoalTree(children.map(entry), (id) => parents.get(id));
}
function details(items) {
  return Object.fromEntries(
    items
      .filter((item) => !recovery(item).forget.length)
      .map((item) => [
        item.uuid,
        {
          management: management(item),
          startState: {
            state: item.pirunid ? "claimed" : item.piauthorized ? "queued" : "idle",
            runId: item.pirunid ?? null,
          },
        },
      ]),
  );
}
async function run() {
  const items = await tasks();
  const visible = items.filter((item) => !recovery(item).forget.length);
  switch (input.action) {
    case "saved-goal": {
      const item = visible.find((item) => item.uuid === input.goalId);
      return (
        item && {
          ...entry(item),
          ...(item.piparent ? { parent: item.piparent } : {}),
          subGoals: subGoals(items).get(item.uuid) ?? [],
        }
      );
    }
    case "question-history":
    case "question-event": {
      const item = items.find((item) => item.uuid === input.goalId && item.pisession);
      if (!item) throw new Error("Question Goal is not in the saved catalog");
      const story = parse(item.pistory, { version: 1, timeline: [], activity: [] });
      if (input.action === "question-history") return story.questionHistory ?? [];
      const event = input.event;
      if (input.legacyTarget) {
        const events = story.questionHistory ?? [];
        const answered = new Set(
          events.filter((e) => e.kind === "answered").map((e) => e.questionId),
        );
        const pending = events.filter(
          (e) =>
            e.path === "legacy" &&
            e.kind === "asked" &&
            e.actor.childId === input.legacyTarget.childId &&
            e.actor.workerEpoch === input.legacyTarget.workerEpoch &&
            !answered.has(e.questionId),
        );
        if (!pending.length) return;
        if (pending.length === 1) event.questionId = pending[0].questionId;
        else event.route = "unattributed";
      }
      appendQuestionHistory(story, event);
      item.pistory = JSON.stringify(story);
      await write([item]);
      return;
    }
    case "load":
      return catalog(items);
    case "initialize":
    case "inspection":
      return {
        state: catalog(items),
        intents: items.flatMap((item) => parse(item.piintent, [])),
        pending: visible
          .filter((item) => item.piauthorized || (item.pirunid && item.pistatus !== "active"))
          .map((item) => item.uuid),
      };
    case "denial-budget": {
      const saved = entry(owned(visible, input.id)).denialBudget;
      return saved ?? { total: 0, consecutive: 0, stopped: false };
    }
    case "denial-budget-update": {
      const item = owned(visible, input.id);
      const budget = input.budget;
      if (
        !budget ||
        !Number.isSafeInteger(budget.total) ||
        budget.total < 0 ||
        !Number.isSafeInteger(budget.consecutive) ||
        budget.consecutive < 0 ||
        typeof budget.stopped !== "boolean"
      )
        throw new Error("Invalid Goal denial budget");
      const current = entry(item).denialBudget ?? { total: 0, consecutive: 0, stopped: false };
      item.pientry = JSON.stringify({
        ...parse(item.pientry, {}),
        denialBudget: {
          total: Math.max(current.total, budget.total),
          consecutive: current.stopped ? current.consecutive : budget.consecutive,
          stopped: current.stopped || budget.stopped,
        },
      });
      await write([item]);
      return;
    }
    case "save": {
      if (revision(items) !== input.expectedRevision) throw new Error("Goal catalog changed");
      const existing = items.flatMap((item) => parse(item.piintent, []));
      if (
        JSON.stringify(orderedIntents(existing)) !==
        JSON.stringify(orderedIntents(input.expectedIntents))
      )
        throw new Error("Goal launch journal changed");
      const next = input.state.entries.map((value, index) => {
        const previous = items.find((item) => item.uuid === value.id);
        const priorBudget = previous ? entry(previous).denialBudget : undefined;
        // Ordinary Goal snapshots do not own audit accounting.
        const denialBudget = priorBudget ?? value.denialBudget;
        return serialize(
          { ...value, ...(denialBudget ? { denialBudget } : {}) },
          previous,
          previous?.piregistry ?? input.state.revision,
          index,
        );
      });
      // Forget uses the existing cleared/deleted Taskwarrior status. Its exact durable
      // receipt makes only that removed Goal absent from the registry projection.
      for (const previous of items) {
        if (next.some((item) => item.uuid === previous.uuid)) continue;
        const receipt = input.state.humanForgetReceipts?.find(
          (value) => value.entryId === previous.uuid,
        );
        if (
          !receipt ||
          !validHumanForgetReceipt(receipt, input.session, input.state.revision) ||
          receipt.expectedRevision !== entry(previous).revision
        )
          throw new Error("Only a confirmed human Forget can remove a Goal");
        next.push(
          serialize(
            { ...entry(previous), status: "cleared" },
            previous,
            previous.piregistry,
            next.length,
          ),
        );
        // Its surviving subGoals move up to its own parent.
        for (const child of next)
          if (child.piparent === previous.uuid) child.piparent = previous.piparent;
      }
      for (const item of next) {
        item.pirecovery = JSON.stringify({
          clear: (input.state.clearRecoveryReceipts ?? []).filter((r) => r.entryId === item.uuid),
          forget: (input.state.humanForgetReceipts ?? []).filter((r) => r.entryId === item.uuid),
        });
        if (changed(item)) item.piregistry = input.state.revision;
        recovery(item);
      }
      for (const receipt of [
        ...(input.state.clearRecoveryReceipts ?? []),
        ...(input.state.humanForgetReceipts ?? []),
      ])
        owned(next, receipt.entryId);
      if (input.management) {
        const item = owned(next, input.management.id ?? input.state.entries.at(-1).id);
        editManagement(item, input.management.change, next);
      }
      // A master whose own work is done waits for open subGoals and completes with the last one.
      let settled = false;
      for (let moved = true; moved; ) {
        moved = false;
        const tree = subGoals(next);
        for (const item of next) {
          if (!tree.has(item.uuid) && item.pistatus !== "paused") continue;
          const value = entry(item);
          const completedNow = originals.get(item.uuid)?.pistatus !== "complete";
          const status = masterStatus(value, tree.get(item.uuid), completedNow);
          if (!status) continue;
          if (status === "paused") {
            // Loaded only here, so other transactions skip the story modules.
            const { emptyGoalStory } = await import("./goal-story-machine.ts");
            const { recordGoalEvent } = await import("./goal-story-updates.ts");
            value.story ??= emptyGoalStory();
            recordGoalEvent(value.story, "completed", WAITING_FOR_SUBGOALS);
          }
          value.status = status;
          value.waiting = status === "paused" ? WAITING_FOR_SUBGOALS : null;
          value.revision++;
          Object.assign(item, serialize(value, item, input.state.revision, item.piorder));
          moved = settled = true;
        }
      }
      const updates = next.filter(changed);
      if (!updates.length && revision(items) !== input.state.revision) updates.push(next[0]);
      for (const item of updates) item.piregistry = input.state.revision;
      await write(next);
      // The registry adopts the settled catalog without reading it back.
      if (settled) return catalog(next.map(normalized));
      return;
    }
    case "intents":
      return items.flatMap((item) => parse(item.piintent, []));
    case "journal": {
      const existing = items.flatMap((item) => parse(item.piintent, []));
      if (
        JSON.stringify(orderedIntents(existing)) !== JSON.stringify(orderedIntents(input.expected))
      )
        throw new Error("Goal launch journal changed");
      const writes = [];
      for (const item of items) {
        const next = input.intents.find((intent) => intent.entryId === item.uuid);
        const previous = parse(item.piintent, [])[0];
        const owner = parse(item.pirunowner, null);
        if (
          previous &&
          JSON.stringify(previous) !== JSON.stringify(next) &&
          owner &&
          JSON.stringify(owner) !== JSON.stringify(input.owner) &&
          processOwnerIsLive(owner)
        )
          throw new Error("Another live Pi owns this Goal launch");
        if (next && ["goals.start", "goals.resume"].includes(next.action)) {
          if (!(await ready(item))) throw new Error("Goal is not ready");
          item.pirunid = next.requestId;
        }
        item.piintent = next ? JSON.stringify([next]) : "";
        if (next) item.pirunowner = JSON.stringify(input.owner);
        if (!next && item.pistatus !== "active") {
          item.pirunid = "";
          item.pirunowner = "";
        }
        if (next && ["goals.start", "goals.resume"].includes(next.action)) item.piauthorized = "";
        writes.push(item);
      }
      await write(writes);
      return;
    }
    case "edit": {
      const item = owned(visible, input.id);
      editManagement(item, input.change, visible, items);
      await write([item]);
      return;
    }
    case "authorize": {
      const item = owned(visible, input.request.expectedGoalId);
      if (entry(item).revision !== input.request.expectedEntryRevision)
        throw new Error("Goal changed");
      item.piauthorized = JSON.stringify({
        request: input.request,
        cwd: input.cwd,
        limits: input.limits,
      });
      await write([item]);
      return ready(item);
    }
    case "ready": {
      const queued = visible.filter((item) => item.piauthorized && !item.pirunid);
      const readiness = await Promise.all(queued.map(ready));
      return queued
        .filter((_, index) => readiness[index])
        .map((item) => {
          const repos = management(item).repos;
          return { ...parse(item.piauthorized), ...(repos.length ? { repos } : {}) };
        });
    }
    case "cancel": {
      const item = owned(visible, input.id);
      item.piauthorized = "";
      await write([item]);
      return;
    }
    default:
      throw new Error("Unknown Goal backend operation");
  }
}
try {
  const value = await run();
  process.stdout.write(
    JSON.stringify({
      value,
      details: details(sessionTasks),
      ownerRead,
      hasQueuedGoals: ownerRead ? hasQueuedGoals() : hasQueuedGoals() || undefined,
    }),
  );
} catch (error) {
  const message = error.stderr?.trim() || error.message;
  process.stdout.write(JSON.stringify({ error: message }));
}
