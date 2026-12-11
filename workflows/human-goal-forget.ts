import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Internal UI authorization only. This is not a tool, RPC action or cleanup proof. */
export type HumanForgetBinding = {
  owner: string;
  entryId: string;
  expectedRevision: number;
  child: unknown;
  pendingIntent: unknown;
};

export type HumanForgetResourceView = {
  sequence: number;
  kind: string;
  key: string;
  resource: Record<string, unknown>;
  status: "gone" | "present" | "unknown" | "recorded";
  detail?: string;
};
export type HumanForgetReport = {
  state: "legacy" | "readable" | "missing" | "corrupt" | "unreadable" | "unverified";
  recordPath?: string;
  /** Raw snapshot rows that could not be authenticated. Never treated as resource views. */
  unverifiedRows?: unknown[];
  recordSha256?: string;
  entries: HumanForgetResourceView[];
  cleanupCommands: string[];
  note?: string;
};

const resourceKinds = new Set([
  "helper",
  "relay",
  "session",
  "volume",
  "cid",
  "vm_launch",
  "vm_identity",
  "vm_boot",
  "worktree",
  "egress_socket",
]);
const allocatorKinds = new Set(
  [...resourceKinds].filter((kind) => !["vm_identity", "vm_boot"].includes(kind)),
);
/** Metadata is retained, never described as a physically absent resource. */
export function isHumanForgetResourceStatus(kind: string, status: unknown): boolean {
  return kind === "created"
    ? status === "recorded" || status === "unknown"
    : resourceKinds.has(kind) &&
        (status === "gone" || status === "present" || status === "unknown");
}

/** Validate the entire diagnostic inventory. This is never an absence certificate. */
export function validHumanForgetResourceViews(value: unknown): value is HumanForgetResourceView[] {
  if (!Array.isArray(value)) return false;
  const reservations = new Map<string, HumanForgetResourceView>();
  const completions = new Map<string, HumanForgetResourceView>();
  const seen = new Set<string>();
  for (const [index, item] of value.entries()) {
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      Object.keys(item).some(
        (key) => !["sequence", "kind", "key", "resource", "status", "detail"].includes(key),
      ) ||
      item.sequence !== index + 1 ||
      typeof item.kind !== "string" ||
      typeof item.key !== "string" ||
      !item.key ||
      /[\0\r\n]/.test(item.key) ||
      !item.resource ||
      typeof item.resource !== "object" ||
      Array.isArray(item.resource) ||
      !Object.keys(item.resource).length ||
      !isHumanForgetResourceStatus(item.kind, item.status) ||
      (item.detail !== undefined && typeof item.detail !== "string")
    )
      return false;
    const key = `${item.kind}\0${item.key}`;
    if (seen.has(key)) return false;
    seen.add(key);
    if (item.kind !== "created") {
      reservations.set(key, item);
      continue;
    }
    const completion = item.resource;
    if (
      Object.keys(completion).length !== 3 ||
      !["kind", "key", "exit_status"].every((field) => Object.hasOwn(completion, field)) ||
      !allocatorKinds.has(completion.kind) ||
      typeof completion.key !== "string" ||
      !completion.key ||
      !Number.isSafeInteger(completion.exit_status) ||
      completion.exit_status < 0 ||
      completion.exit_status > 255 ||
      item.key !== `${completion.kind}/${completion.key}`
    )
      return false;
    const reservationKey = `${completion.kind}\0${completion.key}`;
    if (!reservations.has(reservationKey) || completions.has(reservationKey)) return false;
    completions.set(reservationKey, item);
  }
  for (const [key, reservation] of reservations) {
    if (
      allocatorKinds.has(reservation.kind) &&
      reservation.status === "gone" &&
      completions.get(key)?.status !== "recorded"
    )
      return false;
  }
  return true;
}

type Grant = {
  digest: string;
  expiresAt: number;
  current: () => boolean;
};
const grants = new WeakMap<object, Grant>();
const lifetimeMs = 60_000;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
}
function digest(binding: HumanForgetBinding): string {
  if (
    !binding.owner ||
    !binding.entryId ||
    !Number.isSafeInteger(binding.expectedRevision) ||
    binding.expectedRevision < 1
  )
    throw new Error("Legacy Goal confirmation has an invalid owner or revision");
  return createHash("sha256")
    .update(JSON.stringify(canonical(binding)))
    .digest("hex");
}

const safeText = (value: string) =>
  value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ");
export function humanForgetChecklist(entryId: string, report?: HumanForgetReport): string {
  const lines = [`Forget Goal ${entryId}?`, "Pi cannot prove cleanup automatically."];
  if (report?.state === "readable") {
    if (!validHumanForgetResourceViews(report.entries))
      throw new Error("Corrupt Goal resource inventory. Report this bug before recovery.");
    lines.push("Recorded resources (current checks):");
    for (const item of report.entries) {
      const status =
        item.kind === "created"
          ? item.status === "recorded"
            ? "completion recorded (metadata retained)"
            : "can't verify completion"
          : item.status === "present"
            ? "still present"
            : item.status === "unknown"
              ? "can't check"
              : "gone";
      lines.push(
        `${item.sequence}. ${safeText(item.kind)} ${safeText(item.key)}: ${status}`,
        safeText(JSON.stringify(item.resource)),
        ...(item.detail ? [safeText(item.detail)] : []),
      );
    }
  } else if (report && report.state !== "legacy") {
    lines.push(
      `This new Goal's resource record is ${report.state}. This is a bug; report it.`,
      ...(report.recordPath ? [`Record: ${safeText(report.recordPath)}`] : []),
    );
    for (const [index, row] of (report.unverifiedRows ?? []).entries())
      lines.push(
        `${index + 1}. Unverified snapshot row: can't check. Raw fields are not checked results.`,
        safeText(JSON.stringify(row) ?? String(row)),
      );
  } else lines.push("This older Goal has no complete resource record.");
  if (report?.note) lines.push(safeText(report.note));
  return lines
    .concat([
      "Check its helper lease/service, relay socket, VM and CID lease, volume,",
      "guest worktrees and owned host worktrees. Do not stop unrelated resources.",
      "Forgetting removes only this Goal's records and recovery entry.",
      "It does not stop or delete resources, prove cleanup, or complete the Goal.",
      `To confirm, type FORGET ${entryId}. Leave empty or press Escape to keep it.`,
    ])
    .join("\n");
}

/** Called only after a human selects legacy recovery in the native/Paseo UI.
 * A model tool/managed coordinator has no route to this function. Confirmation
 * must come from the normal UI reply, never a request parameter or model answer.
 */
export async function confirmHumanLegacyForget(
  binding: HumanForgetBinding,
  ctx: ExtensionContext,
  options: {
    isCurrent: () => boolean;
    delegatedChild: boolean;
    report?: HumanForgetReport;
    prepareCleanup?: (commands: string[]) => void;
  },
): Promise<object | null> {
  const expected = digest(binding);
  const current = () =>
    !options.delegatedChild &&
    ctx.hasUI &&
    ctx.isIdle() &&
    ctx.sessionManager.getSessionId() === binding.owner &&
    options.isCurrent();
  if (!current()) throw new Error("Legacy Forget is available only in the owning human UI");
  const report = options.report;
  if (report?.entries.some((item) => item.status === "present")) {
    const choice = await ctx.ui.select(humanForgetChecklist(binding.entryId, report), [
      "Prepare guarded cleanup",
      "Forget Goal records only",
      "Cancel",
    ]);
    if (!current()) return null;
    if (choice === "Prepare guarded cleanup") {
      if (options.prepareCleanup && report.cleanupCommands.length)
        options.prepareCleanup([...report.cleanupCommands]);
      else ctx.ui.notify("Use the owning Goal's guarded cleanup controls first.", "warning");
      return null;
    }
    if (choice !== "Forget Goal records only") return null;
  }
  const answer = await ctx.ui.input(
    humanForgetChecklist(binding.entryId, report),
    "Type the confirmation",
  );
  if (!current() || answer !== `FORGET ${binding.entryId}`) return null;
  const token = Object.freeze({});
  grants.set(token, { digest: expected, expiresAt: Date.now() + lifetimeMs, current });
  return token;
}

/** Consumed once inside the serialized registry transaction after snapshot revalidation. */
export function consumeHumanForgetAuthorization(
  authorization: unknown,
  binding: HumanForgetBinding,
): void {
  if (!authorization || typeof authorization !== "object")
    throw new Error("Human legacy Forget confirmation is required");
  const grant = grants.get(authorization);
  grants.delete(authorization);
  if (
    !grant ||
    Date.now() > grant.expiresAt ||
    !grant.current() ||
    grant.digest !== digest(binding)
  )
    throw new Error("Human legacy Forget confirmation is stale, mismatched or already used");
}
