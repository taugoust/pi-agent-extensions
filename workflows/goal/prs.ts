import { execFile, spawn } from "node:child_process";
import type { RuntimeLifetime } from "../../shared/runtime-lifetime.ts";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { step, MAX_GOAL_PRS, commitOid } from "./pr-record-machine.ts";
export { commitOid, withHead, MAX_GOAL_PRS } from "./pr-record-machine.ts";

/** A pull or merge request that a goal produced. Its state comes from `forge-pr`. */
export interface GoalPr {
  /** Canonical reference: host/owner/repo#number. */
  ref: string;
  url: string;
  title?: string;
  /** The PR's source branch, used to find the worktree it came from. */
  branch?: string;
  /** The source branch's head commit as the forge last reported it. */
  head?: string;
  /** Retained pi-auto publication metadata; fresh checks always use head. */
  headSha?: string;
  state: "open" | "merged" | "closed";
  ci: "green" | "pending" | "failed" | null;
  checkedAt: number;
}

/** One run of the merge gate for one PR, as shown to the user. */
export interface GoalCheck {
  command: string;
  verdict: PrCheck["verdict"];
  /** Why it didn't pass, for example "CI failed". */
  detail?: string;
  at: number;
}

export interface PrCheck {
  verdict: "ok" | "pending" | "failed" | "closed";
  pr: string;
  state: GoalPr["state"];
  title?: string;
  branch?: string;
  /** `forge-pr check` currently emits this field name. */
  head?: string;
  headSha?: string;
  /** Compatibility with forge-pr JSON that uses the raw API field name. */
  head_sha?: string;
  ci?: GoalPr["ci"];
  checks?: Record<string, string>;
}

export interface PrEvent {
  event: string;
  pr?: string;
  /** Stable only for this exact watcher line; persisted notifier receipts deduplicate retries. */
  watchEventId?: string;
  [key: string]: unknown;
}

export const MAX_PI_AUTO_GOAL_PRS = 32;
const CHECK_TIMEOUT_MS = 120_000;
const PR_URL = /^https:\/\/([^/]+)\/(.+?)\/(?:pull|-\/merge_requests)\/(\d+)\/?$/;
const PR_REF = /^([a-z0-9.-]+\.[a-z]{2,})\/([^#\s]+\/[^#\s]+)#(\d+)$/i;

/** The forge-pr executable. Tests point this at a fixture. */
const forgePrBin = () => process.env.PI_FORGE_PR_BIN || "forge-pr";

/** Parse "host/owner/repo#12" or a PR/MR URL into its repository and number. */
export function parsePrRef(input: string): { repo: string; number: number; ref: string } {
  const value = input.trim();
  const match = PR_URL.exec(value) ?? PR_REF.exec(value);
  if (!match) throw new Error("Give the PR as host/owner/repo#number or as its URL");
  const repo = `${match[1].toLowerCase()}/${match[2]}`;
  const number = Number(match[3]);
  return { repo, number, ref: `${repo}#${number}` };
}

/** The exact command line the merge gate runs for a PR. */
export function checkCommand(ref: string, requireGreenCi = true): string[] {
  const { repo, number } = parsePrRef(ref);
  return [
    "forge-pr",
    "-R",
    repo,
    "check",
    String(number),
    ...(requireGreenCi ? ["--ci-green"] : []),
  ];
}

export function gateResult(ref: string, check: PrCheck): GoalCheck {
  const detail =
    check.verdict === "closed"
      ? "Closed without merging"
      : check.verdict === "failed"
        ? "CI failed"
        : check.verdict === "pending"
          ? check.ci === "pending"
            ? "CI running"
            : "Not merged yet"
          : undefined;
  return {
    command: checkCommand(ref).join(" "),
    verdict: check.verdict,
    ...(detail ? { detail } : {}),
    at: Date.now(),
  };
}

/** Validate stored gate results. Bad entries are dropped. */
export function normalizeGoalChecks(
  value: unknown,
  maximum = MAX_GOAL_PRS,
): GoalCheck[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter(
      (check): check is GoalCheck =>
        !!check &&
        typeof check === "object" &&
        typeof check.command === "string" &&
        check.command.length <= 1024 &&
        ["ok", "pending", "failed", "closed"].includes(check.verdict) &&
        (check.detail === undefined || typeof check.detail === "string") &&
        Number.isFinite(check.at),
    )
    .slice(0, maximum);
}

/** Run `forge-pr check` once. Fails if forge-pr is missing or prints no verdict. */
export function checkPr(
  ref: string,
  requireGreenCi: boolean,
  signal?: AbortSignal,
): Promise<PrCheck> {
  const args = checkCommand(ref, requireGreenCi).slice(1);
  return new Promise((resolve, reject) => {
    execFile(
      forgePrBin(),
      args,
      { timeout: CHECK_TIMEOUT_MS, signal, maxBuffer: 1 << 20 },
      (error, stdout, stderr) => {
        if (error && !stdout.trim()) {
          const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
          reject(
            new Error(
              missing
                ? "forge-pr is not installed"
                : `forge-pr check failed: ${stderr.trim() || error.message}`,
            ),
          );
          return;
        }
        try {
          const result = JSON.parse(stdout) as PrCheck;
          if (!["ok", "pending", "failed", "closed"].includes(result.verdict))
            throw new Error("no verdict");
          resolve(result);
        } catch {
          reject(new Error(`forge-pr check printed no verdict: ${stdout.trim().slice(0, 200)}`));
        }
      },
    );
  });
}

export function prFromCheck(ref: string, check: PrCheck, previous?: GoalPr): GoalPr {
  const result = step(
    { prs: previous ? [previous] : [] },
    {
      type: "record",
      ref,
      check: { ...check, head: check.head ?? check.headSha ?? check.head_sha },
      at: Date.now(),
    },
  );
  if (!result.accepted) throw new Error(result.reason);
  const pr = result.state.prs[0];
  return { ...pr, ...(pr.head ? { headSha: pr.head } : {}) };
}

/** Apply a forge observation using a shell-supplied timestamp. */
export function applyPrEvent(pr: GoalPr, event: PrEvent): GoalPr | undefined {
  const result = step(
    { prs: [pr] },
    {
      type: "observe",
      ref: pr.ref,
      observation: event,
      at: Date.now(),
    },
  );
  return result.accepted ? result.state.prs[0] : undefined;
}

/** Events that only refresh the stored PR. A push marks CI pending; the coordinator learns the
 * outcome from the later ci-green or ci-failed. */
const QUIET_EVENTS = new Set(["watching", "error", "push"]);

/** Events worth waking the goal for: a review or comment, or a change to the PR's state or CI.
 * A repeat of what is already stored (CI green again) does not wake it. */
export function isWakeEvent(event: PrEvent, before?: GoalPr, after?: GoalPr): boolean {
  if (QUIET_EVENTS.has(event.event)) return false;
  if (!before || !after) return true;
  return before.state !== after.state || before.ci !== after.ci;
}

/** One `forge-pr watch` process per open PR of a waiting goal. The goal runtime
 * calls `sync` whenever the goal changes, so watchers start and stop with the wait. */
export class PrWatchers {
  private watchers = new Map<string, () => Promise<void>>();

  constructor(
    private readonly onEvent: (ref: string, event: PrEvent) => void | Promise<void>,
    private readonly lifetime: () => RuntimeLifetime,
  ) {}

  /** Watch exactly these PRs. */
  sync(refs: readonly string[]) {
    const lifetime = this.lifetime();
    for (const [ref, close] of this.watchers) {
      if (!refs.includes(ref)) void close();
    }
    if (lifetime.closed) return;
    for (const ref of refs) {
      if (!this.watchers.has(ref)) this.start(ref);
    }
  }

  stopAll() {
    this.sync([]);
  }

  watching(): string[] {
    return [...this.watchers.keys()];
  }

  private start(ref: string) {
    const { repo, number } = parsePrRef(ref);
    const child = spawn(forgePrBin(), ["-R", repo, "watch", String(number)], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const lifetime = this.lifetime();
    const watcherId = randomUUID();
    let eventSequence = 0;
    const lines = createInterface({ input: child.stdout! });
    const exited = lifetime.run(
      `pr-watch/${ref}`,
      () =>
        new Promise<void>((resolve) => {
          child.once("error", () => {});
          child.once("close", () => {
            close();
            resolve();
          });
        }),
    );
    const close = lifetime.defer(`pr-watch/${ref}`, () => {
      this.watchers.delete(ref);
      lines.close();
      child.kill("SIGTERM");
      return exited;
    });
    this.watchers.set(ref, close);
    lines.on("line", (line) => {
      let event: PrEvent;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (this.watchers.get(ref) === close && event && typeof event.event === "string") {
        eventSequence++;
        event.watchEventId = `${watcherId}:${eventSequence}`;
        void lifetime.run("pr-event", () => this.onEvent(ref, event));
      }
    });
  }
}

/** The PRs a waiting goal should be watching: the open ones. */
export function openPrRefs(prs: readonly GoalPr[] | undefined): string[] {
  return (prs ?? []).filter((pr) => pr.state === "open").map((pr) => pr.ref);
}

/** Validate PRs loaded from a goal record. Bad entries are dropped. */
export function normalizeGoalPrs(value: unknown, maximum = MAX_GOAL_PRS): GoalPr[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const prs = value.filter(
    (pr): pr is GoalPr =>
      !!pr &&
      typeof pr === "object" &&
      typeof pr.ref === "string" &&
      typeof pr.url === "string" &&
      ["open", "merged", "closed"].includes(pr.state) &&
      (pr.headSha === undefined || /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(pr.headSha)) &&
      (pr.ci === null || ["green", "pending", "failed"].includes(pr.ci)) &&
      (pr.head === undefined || commitOid(pr.head) !== undefined) &&
      Number.isFinite(pr.checkedAt),
  );
  return prs.slice(0, maximum);
}
