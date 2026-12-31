import { constants, openSync, closeSync, readSync, writeFileSync, renameSync } from "node:fs";
import { redactCommandLine } from "../shared/redact-command.ts";

export type TaskOutcomeState = "delivered" | "partial" | "blocked" | "checkpointed";
export type TaskOutcome = {
  version: 1;
  state: TaskOutcomeState;
  summary: string;
  acceptance: Array<{
    criterion: string;
    status: "passed" | "failed" | "not_run";
    evidence?: string;
  }>;
  artifacts: Array<{ path: string; sha256?: string }>;
  remaining: string[];
  next_action?: string;
  continuation?: "routine" | "needs_input";
};
export type TaskOutcomeSummary = {
  child: number;
  child_id?: string;
  task_id?: string;
  attempt?: number;
  state: TaskOutcomeState | "unreported";
  reported: boolean;
  summary: string;
  next_action?: string;
};
function str(v: any, n: number, label: string) {
  if (typeof v !== "string" || !v.trim() || v.includes("\0") || Buffer.byteLength(v) > n)
    throw new Error(`Invalid ${label}`);
  return v;
}
export function validateAcceptance(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16)
    throw new Error("acceptance must contain at most 16 criteria");
  return value.map((v) => str(v, 500, "acceptance criterion"));
}
/** Fresh tool launches require explicit requirements; retained legacy tasks remain readable. */
export function requireAcceptance(value: unknown): string[] {
  const criteria = validateAcceptance(value);
  if (!criteria.length)
    throw new Error(
      "New delegation requires acceptance: supply 1–16 explicit, task-specific, verifiable " +
        "completion criteria. No worker was launched. Retained legacy tasks may still be resumed " +
        "without adding requirements.",
    );
  if (new Set(criteria.map((v) => v.trim())).size !== criteria.length)
    throw new Error("Duplicate acceptance criteria");
  return criteria;
}
function unmatchedAcceptanceCriteria(acceptance: any[], expected: string[]): string[] {
  return expected.filter((criterion) => !acceptance.some((entry) => entry.criterion === criterion));
}

/** Compare criteria loosely: case, spacing, quote styles and trailing punctuation don't count. */
function looseCriterion(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019\u201c\u201d`"']/g, "")
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/[.;:,!\s]+$/, "")
    .trim();
}

/** "2", "#2", "2." or "criterion 2" name the second assigned criterion. */
function criterionNumber(text: string, count: number): number | undefined {
  const match = /^\s*(?:criterion\s*)?#?(\d{1,2})\.?\s*$/i.exec(text);
  if (!match) return undefined;
  const index = Number(match[1]) - 1;
  return index >= 0 && index < count ? index : undefined;
}

/**
 * Point each reported entry at the assigned criterion it means, so a reworded or numbered
 * criterion isn't rejected. Matches exact text, then a number, then loose text. When the
 * leftover entries and leftover criteria are equal in count, they pair up in order.
 */
function alignAcceptance(acceptance: any[], expected: string[]): void {
  if (!expected.length) return;
  const taken = new Set<number>();
  const pending: any[] = [];
  const claim = (entry: any, index: number | undefined) => {
    if (index === undefined || index < 0 || taken.has(index)) return false;
    taken.add(index);
    entry.criterion = expected[index];
    return true;
  };
  for (const entry of acceptance)
    if (!claim(entry, expected.indexOf(entry.criterion))) pending.push(entry);
  const unresolved = pending.filter(
    (entry) =>
      !claim(entry, criterionNumber(entry.criterion, expected.length)) &&
      !claim(
        entry,
        expected.findIndex(
          (text, index) =>
            !taken.has(index) && looseCriterion(text) === looseCriterion(entry.criterion),
        ),
      ),
  );
  const open = expected.map((_, index) => index).filter((index) => !taken.has(index));
  // An entry that names a number keeps it, even when that number is already used.
  const numbered = unresolved.some((entry) => /^\s*(?:criterion\s*)?#?\d/i.test(entry.criterion));
  if (unresolved.length && unresolved.length === open.length && !numbered)
    unresolved.forEach((entry, position) => claim(entry, open[position]));
}
export const MAX_TASK_OUTCOME_SUMMARY_BYTES = 12_000;
export const MAX_TASK_OUTCOME_ARTIFACTS = 64;
export const MAX_TASK_OUTCOME_BYTES = 128 * 1024;
const SUMMARY_LIMIT = MAX_TASK_OUTCOME_SUMMARY_BYTES;

/** Shorten text to at most limit bytes, marking the cut with an ellipsis. */
function clip(text: string, limit: number): string {
  if (Buffer.byteLength(text) <= limit) return text;
  let end = Math.min(text.length, limit);
  while (end > 0 && Buffer.byteLength(`${text.slice(0, end)}…`) > limit) end -= 1;
  return `${text.slice(0, end)}…`;
}

/** A plain path becomes an entry, and an optional hash that isn't a SHA-256 is dropped. */
function normalizeArtifact(item: unknown): unknown {
  if (typeof item === "string") return { path: item };
  if (!item || typeof item !== "object") return item;
  const artifact = item as { path?: unknown; sha256?: unknown };
  if (artifact.sha256 === undefined) return artifact;
  const hash = typeof artifact.sha256 === "string" ? artifact.sha256.trim().toLowerCase() : "";
  if (/^[a-f0-9]{64}$/.test(hash)) return { ...artifact, sha256: hash };
  const { sha256: _dropped, ...rest } = artifact;
  return rest;
}

/**
 * Fix the two mistakes workers make most when reporting, instead of rejecting the report.
 * A delivered report whose criteria all passed may list follow-ups in remaining; they move
 * into the summary. A summary over the limit is shortened, and plain artifact paths and
 * malformed hashes are fixed. Everything else is left as is.
 */
export function normalizeOutcomeReport(value: any): any {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const report = { ...value };
  const allPassed =
    Array.isArray(report.acceptance) &&
    report.acceptance.length > 0 &&
    report.acceptance.every((entry: any) => entry?.status === "passed" && entry?.evidence);
  const followUps = Array.isArray(report.remaining)
    ? report.remaining.filter((item: unknown) => typeof item === "string" && item.trim())
    : [];
  if (report.state === "delivered" && allPassed && followUps.length) {
    const notes = followUps.map((item: string) => `- ${item}`).join("\n");
    report.summary = `${report.summary ?? ""}\n\nFollow-ups:\n${notes}`;
    report.remaining = [];
  }
  if (typeof report.summary === "string")
    report.summary = clip(report.summary.trim(), SUMMARY_LIMIT);
  if (Array.isArray(report.artifacts)) report.artifacts = report.artifacts.map(normalizeArtifact);
  return report;
}

/** Say exactly what keeps an outcome from counting as delivered. */
function deliveredProblems(v: any): string[] {
  const problems = ["Delivered needs every criterion passed with evidence and no remaining work."];
  if (!v.acceptance.length) problems.push("No acceptance entries were given.");
  for (const entry of v.acceptance) {
    if (entry.status !== "passed") problems.push(`Not passed: ${JSON.stringify(entry.criterion)}.`);
    else if (!entry.evidence) problems.push(`No evidence for: ${JSON.stringify(entry.criterion)}.`);
  }
  if (v.remaining.length)
    problems.push(
      "remaining must be empty when delivered. Move notes and follow-ups into the summary, " +
        "or report partial if task work is unfinished.",
    );
  return problems;
}

export function validateTaskOutcome(v: any, expected: string[] = []): TaskOutcome {
  if (
    !v ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    Object.keys(v).some(
      (k) =>
        ![
          "version",
          "state",
          "summary",
          "acceptance",
          "artifacts",
          "remaining",
          "next_action",
          "continuation",
        ].includes(k),
    )
  )
    throw new Error("Invalid task outcome fields");
  if (v.version !== 1 || !["delivered", "partial", "blocked", "checkpointed"].includes(v.state))
    throw new Error("Invalid task outcome state/version");
  str(v.summary, MAX_TASK_OUTCOME_SUMMARY_BYTES, "outcome summary");
  if (
    !Array.isArray(v.acceptance) ||
    v.acceptance.length > 16 ||
    !Array.isArray(v.artifacts) ||
    v.artifacts.length > MAX_TASK_OUTCOME_ARTIFACTS ||
    !Array.isArray(v.remaining) ||
    v.remaining.length > 16
  )
    throw new Error("Invalid task outcome arrays");
  for (const a of v.acceptance) {
    if (!a || Object.keys(a).some((k) => !["criterion", "status", "evidence"].includes(k)))
      throw new Error("Invalid acceptance entry");
    str(a.criterion, 500, "criterion");
    if (!["passed", "failed", "not_run"].includes(a.status))
      throw new Error("Invalid validation status");
    if (a.evidence !== undefined) str(a.evidence, 1000, "evidence");
  }
  alignAcceptance(v.acceptance, expected);
  if (new Set(v.acceptance.map((a: any) => a.criterion)).size !== v.acceptance.length)
    throw new Error("Duplicate acceptance criteria");
  for (const a of v.artifacts) {
    if (!a || Object.keys(a).some((k) => !["path", "sha256"].includes(k)))
      throw new Error("Invalid artifact");
    str(a.path, 4096, "artifact reference");
    if (a.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(a.sha256))
      throw new Error("Invalid artifact hash");
  }
  v.remaining.forEach((x: any) => str(x, 500, "remaining work"));
  if (v.next_action !== undefined) str(v.next_action, 2000, "next action");
  if (v.state === "delivered") {
    const unmatched = unmatchedAcceptanceCriteria(v.acceptance, expected);
    if (
      !v.acceptance.length ||
      v.remaining.length ||
      v.acceptance.some((a: any) => a.status !== "passed" || !a.evidence) ||
      unmatched.length
    ) {
      if (unmatched.length)
        throw new Error(
          `Assigned acceptance criteria have no matching entry:\n${unmatched
            .map((criterion) => `- ${JSON.stringify(criterion)}`)
            .join("\n")}\nAdd an entry for each, by its text or its number.`,
        );
      throw new Error(deliveredProblems(v).join("\n"));
    }
  }
  if (["partial", "blocked", "checkpointed"].includes(v.state) && !v.next_action)
    throw new Error("Incomplete outcomes require next_action");
  if (v.continuation !== undefined && !["routine", "needs_input"].includes(v.continuation))
    throw new Error("continuation must be routine or needs_input");
  if (
    v.state === "partial" &&
    v.continuation === "routine" &&
    (!v.remaining.length || v.acceptance.some((a: any) => a.status === "failed"))
  )
    throw new Error("Routine continuation requires remaining work and no failed acceptance checks");
  if (Buffer.byteLength(JSON.stringify(v)) > MAX_TASK_OUTCOME_BYTES)
    throw new Error("Outcome exceeds 128 KiB");
  const outcome = JSON.parse(JSON.stringify(v));
  outcome.summary = redactCommandLine(outcome.summary);
  for (const entry of outcome.acceptance)
    if (entry.evidence !== undefined) entry.evidence = redactCommandLine(entry.evidence);
  outcome.remaining = outcome.remaining.map(redactCommandLine);
  if (outcome.next_action !== undefined)
    outcome.next_action = redactCommandLine(outcome.next_action);
  // Continuation only means something on a partial outcome. Elsewhere it is ignored, not refused.
  if (outcome.state !== "partial") delete outcome.continuation;
  return outcome;
}
export function readTaskOutcome(file: string, expected: string[] = []): TaskOutcome | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if ((e as any).code === "ENOENT") return;
    throw e;
  }
  try {
    const data = Buffer.alloc(MAX_TASK_OUTCOME_BYTES + 1);
    const n = readSync(fd, data, 0, data.length, 0);
    if (n > MAX_TASK_OUTCOME_BYTES) throw new Error("Outcome exceeds 128 KiB");
    return validateTaskOutcome(JSON.parse(data.subarray(0, n).toString("utf8")), expected);
  } finally {
    closeSync(fd);
  }
}
export function writeTaskOutcome(file: string, value: unknown): TaskOutcome {
  const outcome = validateTaskOutcome(value);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(outcome), { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
  return outcome;
}
export function outcomeSummary(
  child: number,
  childId: string | undefined,
  outcome?: TaskOutcome,
  error?: string,
): TaskOutcomeSummary {
  return {
    child,
    child_id: childId,
    state: outcome?.state ?? "unreported",
    reported: Boolean(outcome),
    summary: (
      outcome?.summary ??
      error ??
      "No structured task outcome was reported. Execution success is not proof of delivery."
    ).slice(0, 1000),
    next_action: outcome?.next_action?.slice(0, 1000),
  };
}
export function validateOutcomeSummaries(value: any): TaskOutcomeSummary[] {
  if (
    !Array.isArray(value) ||
    value.length > 8 ||
    new Set(value.map((v) => v?.child)).size !== value.length
  )
    throw new Error("Invalid task outcome summaries");
  return value.map((v) => {
    if (
      !v ||
      !Number.isInteger(v.child) ||
      v.child < 1 ||
      v.child > 8 ||
      !["delivered", "partial", "blocked", "checkpointed", "unreported"].includes(v.state) ||
      typeof v.reported !== "boolean"
    )
      throw new Error("Invalid task outcome summary");
    str(v.summary, 4096, "summary");
    if (v.child_id !== undefined && !/^subagent-child-[0-9a-f]{24}$/.test(v.child_id))
      throw new Error("Invalid outcome child identity");
    if (v.next_action !== undefined) str(v.next_action, 4096, "next action");
    if (v.reported !== (v.state !== "unreported")) throw new Error("Invalid reported outcome flag");
    if (v.task_id !== undefined && !/^subagent-task-[0-9a-f]{24}$/.test(v.task_id))
      throw new Error("Invalid outcome task identity");
    if (v.attempt !== undefined && (!Number.isSafeInteger(v.attempt) || v.attempt < 1))
      throw new Error("Invalid task attempt");
    return {
      child: v.child,
      child_id: v.child_id,
      task_id: v.task_id,
      attempt: v.attempt,
      state: v.state,
      reported: v.reported,
      summary: v.summary,
      next_action: v.next_action,
    };
  });
}
