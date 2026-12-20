// Executed under flock by TaskwarriorGoalBackend. No taskrc or personal TASKDATA is inherited.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { processOwnerIsLive } from "../shared/process-owner.ts";
import { appendQuestionHistory } from "../shared/goal-question-history.ts";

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
  piprs: "string",
  pistory: "string",
  pistatus: "string",
  piintent: "string",
  pirunid: "string",
  pirunowner: "string",
  piauthorized: "string",
};
function task(args, stdin) {
  return execFileSync(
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
      input: stdin,
      stdio: "pipe",
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, TASKRC: "/dev/null", TASKDATA: input.taskData },
    },
  );
}
const parse = (value, fallback) => (value ? JSON.parse(value) : fallback);
const allTasks = () => JSON.parse(task(["export"]));
const tasks = () =>
  allTasks()
    .filter((item) => item.pisession === input.session)
    .sort((a, b) => a.piorder - b.piorder);
const revision = (items) => Math.max(0, ...items.map((item) => item.piregistry ?? 0));
const orderedIntents = (intents) => [...intents].sort((a, b) => a.entryId.localeCompare(b.entryId));
const write = (items) => {
  if (items.length) task(["import", "-"], JSON.stringify(items));
};
function entry(item) {
  return {
    ...parse(item.pientry, {}),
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
function ready(item) {
  const result = JSON.parse(task([item.uuid, "+READY", "export"]));
  const scheduled = item.scheduled ? Date.parse(date(item.scheduled)) : 0;
  return result.length > 0 && scheduled <= Date.now();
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
  };
}
function editManagement(item, change, items) {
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
function run() {
  const items = tasks();
  switch (input.action) {
    case "question-history":
    case "question-event": {
      const item = allTasks().find((item) => item.uuid === input.goalId && item.pisession);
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
      write([item]);
      return;
    }
    case "load":
      return { version: 1, revision: revision(items), entries: items.map(entry) };
    case "save": {
      if (revision(items) !== input.expectedRevision) throw new Error("Goal catalog changed");
      const existing = items.flatMap((item) => parse(item.piintent, []));
      if (
        JSON.stringify(orderedIntents(existing)) !==
        JSON.stringify(orderedIntents(input.expectedIntents))
      )
        throw new Error("Goal launch journal changed");
      const next = input.state.entries.map((value, index) =>
        serialize(
          value,
          items.find((item) => item.uuid === value.id),
          input.state.revision,
          index,
        ),
      );
      if (input.management) {
        const item = owned(next, input.management.id ?? next.at(-1).uuid);
        editManagement(item, input.management.change, next);
      }
      write(next);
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
          if (item.pirunid && (!previous || JSON.stringify(previous) !== JSON.stringify(next)))
            throw new Error("Goal run is already claimed");
          if (!ready(item)) throw new Error("Goal is not ready");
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
      write(writes);
      return;
    }
    case "details":
      return Object.fromEntries(
        items.map((item) => [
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
    case "management":
      return management(owned(items, input.id));
    case "edit": {
      const item = owned(items, input.id);
      editManagement(item, input.change, items);
      write([item]);
      return;
    }
    case "authorize": {
      const item = owned(items, input.request.expectedGoalId);
      if (item.pirunid) throw new Error("Goal run is already claimed");
      if (entry(item).revision !== input.request.expectedEntryRevision)
        throw new Error("Goal changed");
      item.piauthorized = JSON.stringify({
        request: input.request,
        cwd: input.cwd,
        limits: input.limits,
      });
      write([item]);
      return ready(item);
    }
    case "ready":
      return items
        .filter((item) => item.piauthorized && !item.pirunid && ready(item))
        .map((item) => parse(item.piauthorized));
    case "cancel": {
      const item = owned(items, input.id);
      item.piauthorized = "";
      write([item]);
      return;
    }
    default:
      throw new Error("Unknown Goal backend operation");
  }
}
try {
  process.stdout.write(JSON.stringify({ value: run() }));
} catch (error) {
  const message = error.stderr?.trim() || error.message;
  process.stdout.write(JSON.stringify({ error: message }));
}
