/**
 * The body of AgentSH's tools/request_approval, made to pass its checks: no control characters
 * (including newlines and tabs) or Unicode format characters in the summary, subject or actor, a
 * flat actor of at most 16 strings in 2 KiB, a subject of at most 8 KiB and a body of at most
 * 64 KiB. Offending characters are stripped, not refused. Normalising twice changes nothing, so the
 * sender can compare the subject AgentSH approves with the one it sent.
 */
export type ApprovalRequestBody = {
  kind: "pane" | "process";
  summary: string;
  subject: Record<string, string>;
  actor?: Record<string, string>;
};

const SUMMARY_BYTES = 500;
const SUBJECT_BYTES = 8 * 1024;
const VALUE_BYTES = 4096;
const ACTOR_KEYS = 16;
const ACTOR_BYTES = 2 * 1024;
const ACTOR_VALUE_BYTES = 512;
const BODY_BYTES = 64 * 1024;
const ACTOR_ORDER = ["kind", "label", "subagent_id", "tool_call_id", "subagent_depth", "task"];

/** Text without control or format characters, on one line. */
export function approvalText(value: string): string {
  return value
    .replace(/\p{Cc}/gu, " ")
    .replace(/\p{Cf}/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** The longest prefix of value within maximum UTF-8 bytes, cut at a character boundary. */
function withinBytes(value: string, maximum: number): string {
  if (Buffer.byteLength(value) <= maximum) return value;
  let text = Buffer.from(value).subarray(0, maximum).toString("utf8");
  while (Buffer.byteLength(text) > maximum || text.endsWith("\uFFFD")) text = text.slice(0, -1);
  return text.trimEnd();
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function scalar(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  return undefined;
}

export function normalizeApprovalRequest(request: {
  kind: unknown;
  summary?: unknown;
  subject?: unknown;
  actor?: unknown;
}): ApprovalRequestBody {
  if (request?.kind !== "pane" && request?.kind !== "process")
    throw new Error(`Unsupported approval kind ${String(request?.kind)}`);
  const subject: Record<string, string> = {};
  const rawSubject =
    request.subject && typeof request.subject === "object"
      ? (request.subject as Record<string, unknown>)
      : {};
  for (const [key, raw] of Object.entries(rawSubject)) {
    const value = scalar(raw);
    const clean = value === undefined ? "" : withinBytes(approvalText(value), VALUE_BYTES);
    if (clean) subject[approvalText(key)] = clean;
  }
  // Keep the subject within its bound by shortening its longest value.
  while (bytes(subject) > SUBJECT_BYTES) {
    const [key, value] = Object.entries(subject).sort((a, b) => b[1].length - a[1].length)[0]!;
    subject[key] = withinBytes(value, Math.max(0, Buffer.byteLength(value) - 256));
    if (!subject[key]) delete subject[key];
  }
  const required = request.kind === "pane" ? "pane_id" : "pid";
  if (!subject[required]) throw new Error(`A ${request.kind} approval needs ${required}`);
  const summary = withinBytes(approvalText(scalar(request.summary) ?? ""), SUMMARY_BYTES);
  let actor: Record<string, string> | undefined;
  if (request.actor && typeof request.actor === "object") {
    actor = {};
    const entries = Object.entries(request.actor as Record<string, unknown>).sort(
      ([a], [b]) =>
        (ACTOR_ORDER.indexOf(a) + 1 || 99) - (ACTOR_ORDER.indexOf(b) + 1 || 99) ||
        a.localeCompare(b),
    );
    for (const [key, raw] of entries) {
      if (Object.keys(actor).length >= ACTOR_KEYS) break;
      const value = scalar(raw);
      const name = approvalText(key);
      const clean = value === undefined ? "" : withinBytes(approvalText(value), ACTOR_VALUE_BYTES);
      if (!name || !clean) continue;
      if (bytes({ ...actor, [name]: clean }) > ACTOR_BYTES) continue;
      actor[name] = clean;
    }
    if (!Object.keys(actor).length) actor = undefined;
  }
  const body: ApprovalRequestBody = {
    kind: request.kind,
    summary,
    subject,
    ...(actor ? { actor } : {}),
  };
  if (bytes(body) > BODY_BYTES) throw new Error("The approval request is too large");
  return body;
}
