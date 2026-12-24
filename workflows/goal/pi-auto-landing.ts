/** Owner-side landing for a Pi Auto Goal whose coordinator says the work is ready.
 *
 * The owner runs these steps itself, outside any Main tool call. Each step uses the existing
 * operation through an injected dependency. Approvals stay in those operations and may wait.
 * Main sees one line per result, and a failed landing keeps the Goal and its Draft.
 */

export type PiAutoLandingStep = "seal" | "review" | "apply" | "publish" | "register";

export interface PiAutoLandingDeps {
  /** Stop the coordinator VM for its Draft and return the Draft ID. The Goal stays active. */
  seal(): Promise<string>;
  review(draftId: string): Promise<void>;
  apply(draftId: string): Promise<void>;
  /** Publish the Draft. Resolves with the publish output, which lists one PR per repository. */
  publish(draftId: string): Promise<string>;
  /** Record a PR on the Goal. Resolves false when that PR was already recorded. */
  registerPr(url: string): Promise<boolean>;
  /** Show one short line to Main. */
  notify(line: string): void;
  /** The Goal's objective. A failure line names it, so Main can tell landings apart. */
  objective?: string;
}

export interface PiAutoLandingResult {
  landed: boolean;
  prs: string[];
  failedStep?: PiAutoLandingStep;
}

const PR_URL = /^https:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/pull\/\d+$/;
const PUBLISHED_PR_LINE = /^\s*Pull request:\s*(\S+)\s*$/;
const MAX_REASON_LENGTH = 300;

/** The PR URLs that a publish printed, in order and without repeats. */
export function parsePublishedPrUrls(output: string): string[] {
  const urls: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = PUBLISHED_PR_LINE.exec(line);
    if (!match || !PR_URL.test(match[1]!) || urls.includes(match[1]!)) continue;
    urls.push(match[1]!);
  }
  return urls;
}

/** A Draft action failure is a JSON result; its summary's last line is pi-auto's own error. */
const FAILURE = /\b(refused|denied|fatal|error|failed|could not|cannot|unable|rejected)\b/i;

/** The cause comes first; pi-auto's closing "retry …" lines only restate it. */
function failureLine(lines: string[]): string | undefined {
  return lines.find((l) => FAILURE.test(l) && !/\bretry pi-auto\b/.test(l));
}

/** The summary lines of the Draft action result, a JSON line possibly followed by other output. */
function summaryLines(text: string): string[] | undefined {
  for (const line of text.split("\n")) {
    try {
      const summary = JSON.parse(line)?.summary;
      if (typeof summary === "string") return summary.trim().split("\n");
    } catch {
      // Not the Draft action result.
    }
  }
  return undefined;
}

function shortReason(text: string): string {
  text = text.replace(/\s+/g, " ").replace(/\.$/, "").trim();
  return (text || "unknown error").slice(0, MAX_REASON_LENGTH);
}

function reasonText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const lines = summaryLines(text);
  return shortReason(lines ? (failureLine(lines) ?? lines.at(-1) ?? "") : text);
}

/** Why a publish printed no PR, such as a denied push. Falls back when the output has nothing. */
function noPrReason(output: string): string {
  const cause = failureLine(summaryLines(output) ?? output.split(/\r?\n/));
  return shortReason(cause ?? "no PR was reported");
}

/** The first line of an objective, short enough for one notice line. */
function goalName(objective: string | undefined): string {
  const line = (objective ?? "").trim().split("\n")[0]!.trim();
  if (!line) return "";
  return ` for "${line.length > 80 ? `${line.slice(0, 79)}…` : line}"`;
}

function stepFailure(step: PiAutoLandingStep, error: unknown, objective?: string): string {
  const reason = reasonText(error);
  return (
    `Landing${goalName(objective)} failed at ${step}: ${reason}. ` +
    `Goal and Draft kept; resume the Goal to retry.`
  );
}

/** Land the coordinator's ready work: seal, review, apply, publish, then record each PR. */
export async function landPiAutoGoal(deps: PiAutoLandingDeps): Promise<PiAutoLandingResult> {
  let step: PiAutoLandingStep = "seal";
  try {
    const draftId = await deps.seal();
    step = "review";
    await deps.review(draftId);
    step = "apply";
    await deps.apply(draftId);
    step = "publish";
    const output = await deps.publish(draftId);
    const urls = parsePublishedPrUrls(output);
    if (!urls.length) {
      deps.notify(stepFailure("publish", noPrReason(output), deps.objective));
      return { landed: false, prs: [], failedStep: "publish" };
    }
    step = "register";
    const prs: string[] = [];
    for (const url of urls) {
      const created = await deps.registerPr(url);
      prs.push(url);
      if (created) deps.notify(`PR opened: ${url}`);
    }
    return { landed: true, prs };
  } catch (error) {
    deps.notify(stepFailure(step, error, deps.objective));
    return { landed: false, prs: [], failedStep: step };
  }
}

/** One landing per Goal at a time. A second ready signal while landing is ignored. */
export function createLandingGate() {
  const running = new Set<string>();
  return {
    /** Starts the landing in the background. Returns false when this Goal is already landing. */
    start(goalId: string, landing: () => Promise<unknown>): boolean {
      if (running.has(goalId)) return false;
      running.add(goalId);
      void landing()
        .catch(() => undefined)
        .finally(() => running.delete(goalId));
      return true;
    },
    running(goalId: string): boolean {
      return running.has(goalId);
    },
  };
}
