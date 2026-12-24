// Automatic answers for AgentSH approval requests, tried before the user is asked.
//
// Order: off switch, requests that go to the user, deterministic rules,
// session cache, classifier, user. Any failure hands the request to the user.
// Automatic answers approve once and carry no session scope.
// The classifier design (a forced decision tool, the request marked as
// untrusted data, failures going to the user) follows ideas from
// czottmann/pi-automode (MIT). No code is copied.
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { userInfo } from "node:os";
import { posix as posixPath } from "node:path";
import { redactArgs, redactCommandLine, redactStrings } from "../shared/redact-command.ts";
import { step, type Event, type State } from "./classifier-machine.js";
import {
  approvalTranscript,
  type ApprovalSubagentContext,
  type ApprovalSubagentTask,
  type ApprovalToolCall,
  type ApprovalUserMessage,
} from "./approval-transcript.js";
import {
  approvalActor,
  isLocalApproval,
  localApprovalSubject,
  type ApprovalOrigin,
  type ApprovalRequest,
  type ApprovalResolution,
} from "./approval-model.js";

// ---------------------------------------------------------------------------
// Requests that go to the user without a model call.
// ---------------------------------------------------------------------------

/** Approval kinds that always remain human-only. */
const NEVER_AUTO_KINDS = new Set(["policy_overlay", "skillcheck", "package"]);
/** Draft landing and publication arrive as kind "approval". The classifier judges them too. */
const DRAFT_ACTION_RULES = new Set([
  "approve-restricted-draft-landing",
  "approve-draft-publication",
]);

/** Kinds the classifier may judge. Anything else goes to the user. */
const CLASSIFIABLE_KINDS = new Set([
  "command",
  "file",
  "network",
  "dns",
  "http_service",
  "pane",
  "process",
]);

type JsonObject = Record<string, unknown>;

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringList(value: unknown) {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

export function draftEgressContextFields(approval: ApprovalRequest) {
  const kind = (approval.kind || "").trim().toLowerCase();
  const draftSessionId = text(approval.fields?.draft_session_id);
  const guestKind = text(approval.fields?.guest_kind);
  if (
    !draftSessionId ||
    !/^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      draftSessionId,
    ) ||
    !["network", "dns"].includes(kind) ||
    !guestKind ||
    !["network", "dns"].includes(guestKind) ||
    (kind !== guestKind && !(kind === "network" && guestKind === "dns"))
  )
    return undefined;
  return { draft_session_id: draftSessionId, guest_kind: guestKind };
}

/**
 * The Goal whose Pi Auto VM sent this routed egress request, if any. AgentSH names the Goal in
 * the actor and derives the delegation's request from it. A spawn_subagent Draft has neither.
 */
export function goalEgressGoalId(approval: ApprovalRequest): string | undefined {
  if (!draftEgressContextFields(approval)) return undefined;
  const actor = approval.origin?.actor;
  const goalId =
    actor && typeof actor === "object" && !Array.isArray(actor)
      ? text((actor as JsonObject).goal_id)
      : undefined;
  return goalId && text(approval.fields?.subagent_request) === `goal-${goalId}`
    ? goalId
    : undefined;
}

function approvalPath(approval: ApprovalRequest) {
  return text(approval.fields?.path) || text(approval.target);
}

function argsOf(approval: ApprovalRequest) {
  return stringList(approval.fields?.args);
}

/** The AgentSH origin of a request, or undefined when AgentSH did not send one. */
function originOf(approval: ApprovalRequest): ApprovalOrigin | undefined {
  const origin = approval.origin;
  return origin && typeof origin === "object" && !Array.isArray(origin) ? origin : undefined;
}

/** Why a request must go to the user without a model call, if it must. */
export function neverAutoReason(approval: ApprovalRequest): string | undefined {
  const kind = (approval.kind || "").trim().toLowerCase();
  const rule = (approval.rule || "").trim();
  if (rule.toLowerCase().startsWith("base-")) return `base policy rule ${rule}`;
  if (NEVER_AUTO_KINDS.has(kind)) return `${kind} approvals go to the user`;
  if (kind === "approval" && DRAFT_ACTION_RULES.has(rule.toLowerCase())) return undefined;
  if (!CLASSIFIABLE_KINDS.has(kind)) return `unsupported approval kind ${kind || "(none)"}`;

  return undefined;
}

// ---------------------------------------------------------------------------
// Git worktree discovery. Reads git's own files and runs no commands.
// ---------------------------------------------------------------------------

export type AutoApprovalFs = {
  realpath(path: string): string;
  readFile(path: string): string;
  readdir(path: string): string[];
  kind(path: string): "file" | "directory" | undefined;
};

export const nodeAutoApprovalFs: AutoApprovalFs = {
  realpath: (path) => realpathSync(path),
  readFile: (path) => readFileSync(path, "utf8"),
  readdir: (path) => readdirSync(path),
  kind(path) {
    try {
      const stats = statSync(path);
      return stats.isDirectory() ? "directory" : stats.isFile() ? "file" : undefined;
    } catch {
      return undefined;
    }
  },
};

function isUnder(path: string, root: string) {
  return path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/** Realpath of an absolute path that may not exist yet: resolve the nearest existing parent. */
export function realpathNearest(fs: AutoApprovalFs, path: string): string | undefined {
  if (!posixPath.isAbsolute(path)) return undefined;
  let current = posixPath.normalize(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return posixPath.join(fs.realpath(current), ...rest.reverse());
    } catch {
      if (current === "/") return undefined;
      rest.push(posixPath.basename(current));
      current = posixPath.dirname(current);
    }
  }
}

export type GitCheckout = {
  /** Working tree root (real path). */
  root: string;
  /** Shared git directory of the repository (real path). */
  commonDir: string;
  /** Name under <commonDir>/worktrees when this is a linked worktree. */
  linkedName?: string;
};

function readGitdirPointer(fs: AutoApprovalFs, file: string): string | undefined {
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(fs.readFile(file));
    if (!match) return undefined;
    return posixPath.resolve(posixPath.dirname(file), match[1].trim());
  } catch {
    return undefined;
  }
}

/** Find the checkout that contains `start` by walking up to a `.git` entry. */
export function findGitCheckout(fs: AutoApprovalFs, start: string): GitCheckout | undefined {
  let current = realpathNearest(fs, start);
  for (let depth = 0; current && depth < 64; depth++) {
    const dotGit = posixPath.join(current, ".git");
    const kind = fs.kind(dotGit);
    if (kind === "directory") return { root: current, commonDir: dotGit };
    if (kind === "file") {
      const pointer = readGitdirPointer(fs, dotGit);
      if (!pointer) return undefined;
      let gitDir: string;
      try {
        gitDir = fs.realpath(pointer);
      } catch {
        return undefined;
      }
      let commonDir = gitDir;
      try {
        commonDir = fs.realpath(
          posixPath.resolve(gitDir, fs.readFile(`${gitDir}/commondir`).trim()),
        );
      } catch {
        return undefined;
      }
      const worktreesDir = posixPath.join(commonDir, "worktrees");
      const linkedName =
        posixPath.dirname(gitDir) === worktreesDir ? posixPath.basename(gitDir) : undefined;
      return linkedName ? { root: current, commonDir, linkedName } : undefined;
    }
    if (current === "/") return undefined;
    current = posixPath.dirname(current);
  }
  return undefined;
}

/** Linked worktrees registered in a repository, verified in both directions. */
export function linkedWorktrees(fs: AutoApprovalFs, commonDir: string) {
  const result: Array<{ name: string; root: string }> = [];
  let names: string[] = [];
  try {
    names = fs.readdir(posixPath.join(commonDir, "worktrees"));
  } catch {
    return result;
  }
  for (const name of names) {
    const adminDir = posixPath.join(commonDir, "worktrees", name);
    try {
      const pointer = fs.readFile(posixPath.join(adminDir, "gitdir")).trim();
      const root = fs.realpath(posixPath.dirname(posixPath.resolve(adminDir, pointer)));
      const back = readGitdirPointer(fs, posixPath.join(root, ".git"));
      if (back && fs.realpath(back) === fs.realpath(adminDir)) result.push({ name, root });
    } catch {
      // Stale or partial worktree entries are ignored.
    }
  }
  return result;
}

/** The branch checked out in a worktree, read from its own HEAD file. */
function checkoutBranch(fs: AutoApprovalFs, checkout: GitCheckout): string | undefined {
  const head = checkout.linkedName
    ? `${checkout.commonDir}/worktrees/${checkout.linkedName}/HEAD`
    : `${checkout.commonDir}/HEAD`;
  try {
    return /^ref:\s+(refs\/heads\/\S+)\s*$/m.exec(fs.readFile(head))?.[1];
  } catch {
    return undefined;
  }
}

/** A ref may be loose or present only in packed-refs. */
function refExists(fs: AutoApprovalFs, commonDir: string, ref: string) {
  if (fs.kind(`${commonDir}/${ref}`) !== undefined) return true;
  try {
    return fs
      .readFile(`${commonDir}/packed-refs`)
      .split(/\r?\n/)
      .some((line) => !line.startsWith("#") && !line.startsWith("^") && line.endsWith(` ${ref}`));
  } catch {
    return false;
  }
}

/** Approve only the requesting worktree's Git data and its current/new branch refs. */
function commonDirWriteAllowed(
  fs: AutoApprovalFs,
  commonDir: string,
  requester: GitCheckout,
  rel: string,
) {
  if (/^objects\//.test(rel)) return true;

  const admin = /^worktrees\/([^/]+)\/(.+)$/.exec(rel);
  if (admin && requester.linkedName === admin[1]) {
    return /^(index(?:\.lock)?|HEAD|logs\/HEAD|locked|gitdir|commondir)$/.test(admin[2]);
  }
  if (!requester.linkedName && /^(index(?:\.lock)?|HEAD|logs\/HEAD)$/.test(rel)) return true;

  const ref = rel.startsWith("logs/") ? rel.slice("logs/".length) : rel;
  if (!ref.startsWith("refs/heads/")) return false;
  const candidate = ref.endsWith(".lock") ? ref.slice(0, -".lock".length) : ref;
  const currentBranch = checkoutBranch(fs, requester);
  return candidate === currentBranch || !refExists(fs, commonDir, candidate);
}

// ---------------------------------------------------------------------------
// Deterministic approvals.
// ---------------------------------------------------------------------------

export type RequesterContext = {
  kind: "parent" | "subagent";
  label?: string;
  /** Real path of the requester's working directory, when known. */
  cwd?: string;
  subagentId?: string;
  /**
   * Set for subagent requests that carry an AgentSH origin. Rule approvals then
   * cover only the subagent's own worktree.
   */
  ownWorktreeOnly?: boolean;
};

export type AutoApprovalContext = {
  /** Real paths of the session workspace roots. */
  workspaceRoots: string[];
  requester: RequesterContext;
  /** Root-session user messages, oldest first and newest last. */
  recentUserMessages?: ApprovalUserMessage[];
  /** Agent tool calls without assistant prose or tool results. */
  recentToolCalls?: ApprovalToolCall[];
  /** Explicit agent-authored delegation task for a subagent request. */
  subagentTask?: ApprovalSubagentTask;
  subagentContext?: ApprovalSubagentContext;
};

type RuleApproval = { reason: string; resolution: ApprovalResolution };

function sessionCheckouts(fs: AutoApprovalFs, roots: string[]) {
  const checkouts: GitCheckout[] = [];
  const add = (checkout: GitCheckout | undefined) => {
    if (checkout && !checkouts.some((c) => c.root === checkout.root)) checkouts.push(checkout);
  };
  for (const root of roots) {
    const checkout = findGitCheckout(fs, root);
    if (checkout) {
      add(checkout);
      continue;
    }
    // A workspace such as ~/Workspace that holds repositories: count the checkouts directly in it.
    let names: string[] = [];
    try {
      names = fs.readdir(root);
    } catch {
      continue;
    }
    for (const name of names) {
      const child = posixPath.join(root, name);
      if (fs.kind(posixPath.join(child, ".git")) !== undefined) add(findGitCheckout(fs, child));
    }
  }
  return checkouts;
}

function hasGitSegment(path: string) {
  return path.split("/").includes(".git");
}

/** Approve outside-workspace file access that stays inside the session's own git worktrees. */
export function ruleApproval(
  approval: ApprovalRequest,
  context: AutoApprovalContext,
  fs: AutoApprovalFs = nodeAutoApprovalFs,
): RuleApproval | undefined {
  if ((approval.kind || "").trim().toLowerCase() !== "file") return undefined;
  if (!(approval.rule || "").includes("outside-workspace")) return undefined;
  const raw = approvalPath(approval);
  const path = raw && realpathNearest(fs, raw);
  if (!path) return undefined;
  const once = (reason: string): RuleApproval => ({
    reason,
    resolution: { decision: "approve", scope: "once", reason },
  });
  const requester = context.requester.cwd ? findGitCheckout(fs, context.requester.cwd) : undefined;
  const sessionRepos = sessionCheckouts(fs, context.workspaceRoots);
  for (const checkout of sessionRepos) {
    for (const worktree of linkedWorktrees(fs, checkout.commonDir)) {
      if (!isUnder(path, worktree.root)) continue;
      if (hasGitSegment(path.slice(worktree.root.length))) continue;
      if (context.requester.ownWorktreeOnly && requester?.root !== worktree.root) continue;
      return once(`path is inside linked worktree ${worktree.root} of the session repository`);
    }
  }
  if (!requester || !sessionRepos.some((checkout) => checkout.commonDir === requester.commonDir))
    return undefined;
  if (!isUnder(path, requester.commonDir)) return undefined;
  const rel = path.slice(requester.commonDir.length + 1);
  if (commonDirWriteAllowed(fs, requester.commonDir, requester, rel)) {
    return once(`git metadata ${rel} of the requesting worktree repository`);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Classifier contract.
// ---------------------------------------------------------------------------

export type ClassifierRequest = {
  request: {
    kind: string;
    rule?: string;
    target?: string;
    path?: string;
    operation?: string;
    command?: string;
    args?: string[];
    policy_message?: string;
    /** For pane and process requests: what Pi would follow and what that grants. */
    subject?: Record<string, string>;
  };
  /** What AgentSH reports about the command that triggered the request. */
  origin?: {
    command?: string;
    args?: string[];
    cwd?: string;
    subagent_id?: string;
    tool_call_id?: string;
    /** The triggering process first, then its parents. */
    processes?: Array<{ comm?: string; exe?: string; args?: string[] }>;
  };
  session_workspace: string[];
  requester: {
    kind: "parent" | "subagent";
    label?: string;
    cwd?: string;
    worktree?: string;
    subagent_id?: string;
  };
  /** Login name of the user running Pi, from the Pi process. */
  session_user?: string;
  recent_user_messages: ApprovalUserMessage[];
  recent_tool_calls: ApprovalToolCall[];
  subagent_task?: ApprovalSubagentTask;
  subagent_context?: ApprovalSubagentContext;
};

export type ClassifierVerdict = {
  decision: "approve" | "ask";
  reason: string;
  model?: string;
  /** Set when no valid decision was produced. Failures are not cached. */
  failure?: "infrastructure" | "malformed";
};

export type ClassifyFn = (
  request: ClassifierRequest,
  options: { signal: AbortSignal; deadline: number },
) => Promise<ClassifierVerdict>;

let processUser: string | undefined | null = null;
/** Login name of the user running Pi. The agent can't change it. */
export function sessionUser() {
  if (processUser === null) {
    try {
      processUser = userInfo().username || undefined;
    } catch {
      processUser = undefined;
    }
  }
  return processUser;
}
const ORIGIN_PROCESS_LIMIT = 4;
const ORIGIN_PROCESS_ARGS_LIMIT = 16;
/** Args kept in the classifier view and in audit-log origins. */
const ARGS_LIMIT = 64;
/** Longest origin string kept in the audit log before it is cut. */
const ORIGIN_TEXT_LIMIT = 512;

function classifierOrigin(approval: ApprovalRequest): ClassifierRequest["origin"] {
  const origin = originOf(approval);
  if (!origin) return undefined;
  const args = stringList(origin.args);
  const processes = (Array.isArray(origin.processes) ? origin.processes : [])
    .slice(0, ORIGIN_PROCESS_LIMIT)
    .map((proc) => {
      const procArgs = stringList(proc?.args).slice(0, ORIGIN_PROCESS_ARGS_LIMIT);
      return {
        comm: text(proc?.comm),
        exe: text(proc?.exe),
        args: procArgs.length ? procArgs : undefined,
      };
    })
    .filter((proc) => proc.comm || proc.exe || proc.args);
  return {
    command: text(origin.command),
    args: args.length ? args.slice(0, ARGS_LIMIT) : undefined,
    cwd: text(origin.cwd),
    subagent_id: text(origin.subagent_id),
    tool_call_id: text(origin.tool_call_id),
    processes: processes.length ? processes : undefined,
  };
}

/**
 * The pane or process the classifier judges. Start tokens, the tmux socket and the pane title say
 * nothing about the request, and secret-looking arguments are hidden.
 */
function localSubject(approval: ApprovalRequest) {
  const {
    pane_start: _paneStart,
    start_token: _startToken,
    tmux_socket: _socket,
    title: _title,
    ...subject
  } = localApprovalSubject(approval);
  for (const key of ["command", "cmdline", "summary"] as const)
    if (subject[key]) subject[key] = redactCommandLine(subject[key]!);
  return subject as Record<string, string>;
}

export function classifierRequest(
  approval: ApprovalRequest,
  context: AutoApprovalContext,
  fs: AutoApprovalFs = nodeAutoApprovalFs,
): ClassifierRequest {
  const fields = approval.fields || {};
  const args = argsOf(approval);
  const worktree = context.requester.cwd ? findGitCheckout(fs, context.requester.cwd) : undefined;
  const transcript = approvalTranscript(
    (context.recentUserMessages || []).map((item) => ({
      type: "message",
      message: { role: "user", content: item.text },
    })),
    {
      toolCallBranch: (context.recentToolCalls || []).map((item) => ({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", name: item.name, arguments: item.arguments }],
        },
      })),
      subagentTask: context.subagentTask,
      subagentContext: context.requester.kind === "subagent" ? context.subagentContext : undefined,
    },
  );
  transcript.recent_user_messages.forEach((item, index) => {
    const source = context.recentUserMessages?.at(-transcript.recent_user_messages.length + index);
    item.truncated ||= Boolean(source?.truncated);
  });
  transcript.recent_tool_calls.forEach((item, index) => {
    const source = context.recentToolCalls?.at(-transcript.recent_tool_calls.length + index);
    item.truncated ||= Boolean(source?.truncated);
  });
  const draftEgress = draftEgressContextFields(approval);
  // The request, origin and transcript can all carry a command line with a token in it.
  return redactStrings({
    request: {
      kind: (approval.kind || "").trim(),
      ...(draftEgress || {}),
      rule: text(approval.rule),
      target: text(approval.target),
      path: text(fields.path),
      operation: text(fields.operation),
      command: text(fields.command),
      args: args.length ? args.slice(0, ARGS_LIMIT) : undefined,
      policy_message: text(approval.message),
      subject: isLocalApproval(approval) ? localSubject(approval) : undefined,
    },
    origin: classifierOrigin(approval),
    session_workspace: context.workspaceRoots,
    requester: {
      kind: context.requester.kind,
      label: context.requester.label,
      cwd: context.requester.cwd,
      worktree: worktree?.linkedName
        ? `linked git worktree ${worktree.root} ` +
          `of repository ${posixPath.dirname(worktree.commonDir)}`
        : worktree
          ? `main checkout ${worktree.root}`
          : undefined,
      subagent_id: context.requester.subagentId,
    },
    session_user: sessionUser(),
    recent_user_messages: transcript.recent_user_messages,
    recent_tool_calls: transcript.recent_tool_calls,
    subagent_task: transcript.subagent_task,
    ...(transcript.subagent_context ? { subagent_context: transcript.subagent_context } : {}),
  });
}

// ---------------------------------------------------------------------------
// Decision engine.
// ---------------------------------------------------------------------------

export type AutoSource = "rule" | "cache" | "classifier";

export type AutoDecision =
  | {
      action: "approve";
      source: AutoSource;
      reason: string;
      resolution: ApprovalResolution;
      model?: string;
    }
  | {
      action: "ask";
      source: "disabled" | "never-auto" | AutoSource;
      reason: string;
      model?: string;
    };

type CacheEntry = {
  decision: "approve" | "ask";
  reason: string;
  userDenied?: boolean;
};

function classifierContextSignature(context: AutoApprovalContext) {
  return JSON.stringify([
    context.recentUserMessages || [],
    context.recentToolCalls || [],
    context.subagentTask,
    context.requester.kind === "subagent" ? context.subagentContext : undefined,
  ]);
}

export type AutoApproverOptions = {
  enabled: () => boolean;
  classify?: ClassifyFn;
  /** Time budget for one classifier attempt. */
  attemptTimeoutMs: number;
  /** Number of models the classifier may try (primary plus fallbacks). */
  attempts?: () => number;
  fs?: AutoApprovalFs;
  now?: () => number;
  /** Do not start the classifier this close to the approval's expiry. */
  expirySlackMs?: number;
};

/** The /nix/store/<hash>-<name> path that holds `path`, if it is inside one. */
export function nixStorePath(path: string | undefined) {
  if (!path) return undefined;
  const match = /^(\/nix\/store\/[0-9a-z]{32}-[^/]+)\/./.exec(posixPath.normalize(path));
  return match?.[1];
}

/**
 * Cache key for a request. A command in a Nix store path is keyed by the store
 * path, so an answer for one executable covers the others in the same package
 * when everything else matches.
 */
export function requestSignature(approval: ApprovalRequest, requesterCwd?: string) {
  const fields = approval.fields || {};
  const origin = originOf(approval);
  const kind = (approval.kind || "").trim().toLowerCase();
  // A pane or process approval names one identity; a new start token is a new request.
  if (isLocalApproval(approval)) {
    const subject = localApprovalSubject(approval);
    return JSON.stringify([
      kind,
      subject.tmux_socket || "",
      subject.pane_id || "",
      subject.pane_start || "",
      subject.pid || "",
      subject.start_token || "",
      subject.log_path || "",
      requesterCwd || "",
    ]);
  }
  const executable = (value: string | undefined) =>
    (kind === "command" && nixStorePath(value)) || value || "";
  return JSON.stringify([
    kind,
    approval.rule || "",
    executable(approval.target),
    text(fields.path) || "",
    text(fields.operation) || "",
    executable(text(fields.command)),
    argsOf(approval),
    requesterCwd || "",
    text(origin?.command) || "",
    stringList(origin?.args),
    text(origin?.cwd) || "",
  ]);
}

export function autoApprovalReason(source: AutoSource, reason: string) {
  return `auto-approved in Pi (${source}): ${reason}`;
}

export class AutoApprover {
  readonly #options: AutoApproverOptions;
  readonly #cache = new Map<string, CacheEntry>();

  constructor(options: AutoApproverOptions) {
    this.#options = options;
  }

  get #fs() {
    return this.#options.fs || nodeAutoApprovalFs;
  }
  #now() {
    return (this.#options.now || Date.now)();
  }

  /** Forget cached answers, e.g. on session switch or reset. */
  clear() {
    this.#cache.clear();
  }

  /**
   * After a user denial Pi asks the user again for this signature. Allow-once is not remembered.
   */
  recordUserResolution(
    approval: ApprovalRequest,
    context: AutoApprovalContext,
    resolution: ApprovalResolution,
  ) {
    if (resolution.decision !== "deny") return;
    this.#cache.set(requestSignature(approval, context.requester.cwd), {
      decision: "ask",
      reason: "the user denied this request earlier",
      userDenied: true,
    });
  }

  async decide(
    approval: ApprovalRequest,
    context: AutoApprovalContext,
    signal?: AbortSignal,
  ): Promise<AutoDecision> {
    if (!this.#options.enabled())
      return { action: "ask", source: "disabled", reason: "automatic approvals are off" };
    const never = neverAutoReason(approval);
    if (never) return { action: "ask", source: "never-auto", reason: never };
    if (isLocalApproval(approval)) return await this.#decideLocal(approval, context, signal);

    let rule: RuleApproval | undefined;
    try {
      rule = ruleApproval(approval, context, this.#fs);
    } catch {
      rule = undefined;
    }
    if (rule) return withReason({ action: "approve", source: "rule", ...rule });

    const signature = requestSignature(approval, context.requester.cwd);
    if (this.#cache.get(signature)?.userDenied) {
      return { action: "ask", source: "cache", reason: "the user denied this request earlier" };
    }
    const cacheKey = `${signature}\0${classifierContextSignature(context)}`;
    const cached = this.#cache.get(cacheKey);
    if (cached?.decision === "approve")
      return withReason({
        action: "approve",
        source: "cache",
        reason: cached.reason,
        resolution: { decision: "approve", scope: "once" },
      });
    if (cached) return { action: "ask", source: "cache", reason: cached.reason };

    const verdict = await this.#classify(approval, context, signal);
    if (!verdict.failure) this.#cache.set(cacheKey, verdict);
    if (verdict.decision === "approve" && !verdict.failure)
      return withReason({
        action: "approve",
        source: "classifier",
        reason: verdict.reason,
        model: verdict.model,
        resolution: { decision: "approve", scope: "once" },
      });
    return { action: "ask", source: "classifier", reason: verdict.reason, model: verdict.model };
  }

  /**
   * Pane and process approvals: no rules and no remembered approvals, since each covers one exact
   * identity. Only the classifier may approve, and only for a clear request from the user.
   */
  async #decideLocal(
    approval: ApprovalRequest,
    context: AutoApprovalContext,
    signal?: AbortSignal,
  ): Promise<AutoDecision> {
    if (!context.recentUserMessages?.some((message) => message.text.trim()))
      return { action: "ask", source: "never-auto", reason: "no user request to compare with" };
    // A denial or an earlier "ask" holds for retries and parallel requests of the same pane or
    // process. Approvals are never remembered.
    const signature = requestSignature(approval, context.requester.cwd);
    if (this.#cache.get(signature)?.userDenied) {
      return { action: "ask", source: "cache", reason: "the user denied this request earlier" };
    }
    const cacheKey = `${signature}\0${classifierContextSignature(context)}`;
    const cached = this.#cache.get(cacheKey);
    if (cached?.decision === "ask")
      return { action: "ask", source: "cache", reason: cached.reason };
    const verdict = await this.#classify(approval, context, signal);
    if (verdict.decision === "ask" && !verdict.failure) this.#cache.set(cacheKey, verdict);
    if (verdict.decision === "approve" && !verdict.failure)
      return withReason({
        action: "approve",
        source: "classifier",
        reason: verdict.reason,
        model: verdict.model,
        resolution: { decision: "approve", scope: "once" },
      });
    return { action: "ask", source: "classifier", reason: verdict.reason, model: verdict.model };
  }

  async #classify(
    approval: ApprovalRequest,
    context: AutoApprovalContext,
    outer?: AbortSignal,
  ): Promise<ClassifierVerdict> {
    const classify = this.#options.classify;
    let state: State = step(
      { kind: "budget-idle" },
      { type: "budget-configured", configured: Boolean(classify) },
    ).state;
    const controller = new AbortController();
    const dispatch = (event: Event) => {
      const transition = step(state, event);
      state = transition.state;
      for (const effect of transition.effects) {
        if (effect.type === "abort") controller.abort();
      }
      return state;
    };
    if (state.kind === "done") return state.verdict;
    const budget = dispatch({
      type: "budget-start",
      now: this.#now(),
      attempts: this.#options.attempts?.() ?? 1,
      attemptTimeoutMs: this.#options.attemptTimeoutMs,
      expires: approval.expires_at ? Date.parse(approval.expires_at) : NaN,
      expirySlackMs: this.#options.expirySlackMs ?? 3000,
    });
    if (budget.kind === "done") return budget.verdict;
    if (budget.kind !== "context") throw new Error("unexpected classifier budget state");
    const { deadline, now } = budget;
    let request: ClassifierRequest;
    try {
      request = classifierRequest(approval, context, this.#fs);
      dispatch({ type: "context-ready" });
    } catch (error) {
      const result = dispatch({ type: "context-failed", error: message(error) });
      if (result.kind === "done") return result.verdict;
      throw error;
    }
    const abort = () => dispatch({ type: "classifier-abort" });
    outer?.addEventListener("abort", abort, { once: true });
    if (outer?.aborted) abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<State>((resolve) => {
      timer = setTimeout(() => resolve(dispatch({ type: "classifier-timeout" })), deadline - now);
    });
    let result: State;
    try {
      result = await Promise.race([
        classify!(request, { signal: controller.signal, deadline }).then((verdict) =>
          dispatch({ type: "classifier-verdict", verdict }),
        ),
        timeout,
      ]);
    } catch (error) {
      result = dispatch({ type: "classifier-failed", error: message(error) });
    } finally {
      if (timer) clearTimeout(timer);
      outer?.removeEventListener("abort", abort);
    }
    if (result.kind !== "done") throw new Error("unexpected classifier outcome state");
    return result.verdict;
  }
}

// Automatic answers approve once with no scope fields. A session scope would
// let AgentSH allow later requests, protected paths included, without asking,
// and it would outlast the off switch and Pi restarts.
function withReason<
  T extends { source: AutoSource; reason: string; resolution: ApprovalResolution },
>(decision: T): T {
  return {
    ...decision,
    resolution: {
      decision: "approve",
      scope: "once",
      reason: autoApprovalReason(decision.source, decision.reason),
    },
  };
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Requester and audit helpers.
// ---------------------------------------------------------------------------

/**
 * Who asked: the parent session or an AgentSH subagent, with its cwd when known.
 *
 * When AgentSH sends an origin, its subagent id identifies the caller. A subagent's
 * cwd comes from Pi's own record of where the subagent started and falls back to
 * the origin cwd. The origin cwd is the command's cwd, which the agent chooses, so
 * it does not replace that record. For the parent the origin cwd is used directly.
 * `resolveCwd` maps AgentSH virtual paths to host paths.
 */
export function approvalRequester(
  approval: ApprovalRequest,
  subagentCwds: ReadonlyMap<string, string>,
  parentCwd?: string,
  resolveCwd: (path: string) => string | undefined = (path) => path,
): RequesterContext {
  const origin = originOf(approval);
  const actor = approvalActor(approval) as JsonObject | undefined;
  const originActor =
    origin?.actor && typeof origin.actor === "object" ? (origin.actor as JsonObject) : undefined;
  const label = text(actor?.label) || text(originActor?.label);
  const rawOriginCwd = text(origin?.cwd);
  const originCwd = rawOriginCwd?.startsWith("/") ? resolveCwd(rawOriginCwd) : undefined;
  const subagentId =
    text(origin?.subagent_id) || text(actor?.subagent_id) || text(originActor?.subagent_id);
  if (!subagentId) return { kind: "parent", label, cwd: originCwd || parentCwd };
  const cwd = subagentCwds.get(subagentId) || originCwd;
  if (!origin) return { kind: "subagent", label, cwd };
  return { kind: "subagent", label, cwd, subagentId, ownWorktreeOnly: true };
}

/** The command AgentSH reports as the trigger. Logged only, not used for decisions. */
export type AutoDecisionOrigin = {
  command?: string;
  args?: string[];
  cwd?: string;
};

export type AutoDecisionRecord = {
  timestamp: string;
  approval_id: string;
  kind?: string;
  rule?: string;
  target?: string;
  source: string;
  decision: "approve" | "ask";
  reason: string;
  model?: string;
  requester?: string;
  origin?: AutoDecisionOrigin;
};

function boundedText(value: string, limit = ORIGIN_TEXT_LIMIT) {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

/**
 * The origin fields for the audit log. Undefined when AgentSH sent no origin or
 * none of its fields are usable. Strings and the arg count are bounded.
 */
function auditOrigin(approval: ApprovalRequest): AutoDecisionOrigin | undefined {
  const origin = originOf(approval);
  if (!origin) return undefined;
  const command = text(origin.command);
  const args = redactArgs(stringList(origin.args).slice(0, ARGS_LIMIT)).map((arg) =>
    boundedText(arg),
  );
  const cwd = text(origin.cwd);
  if (!command && !args.length && !cwd) return undefined;
  return {
    ...(command ? { command: boundedText(redactCommandLine(command)) } : {}),
    ...(args.length ? { args } : {}),
    ...(cwd ? { cwd: boundedText(cwd) } : {}),
  };
}

/**
 * One line naming the origin command and args for status lists. Undefined when
 * the origin has no command.
 */
export function autoDecisionOriginSummary(origin: AutoDecisionOrigin | undefined, limit = 120) {
  if (!origin?.command) return undefined;
  const line = [origin.command, ...(origin.args || [])].join(" ").replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
}

export function autoDecisionRecord(
  approval: ApprovalRequest,
  decision: AutoDecision,
  requester: RequesterContext,
  now = new Date(),
): AutoDecisionRecord {
  const origin = auditOrigin(approval);
  return {
    timestamp: now.toISOString(),
    approval_id: approval.id,
    kind: approval.kind,
    rule: approval.rule,
    target: redactStrings(approval.target || text(approval.fields?.path)),
    source: decision.source,
    decision: decision.action,
    reason: decision.reason,
    model: decision.model,
    requester:
      requester.kind === "subagent"
        ? `subagent${requester.label ? ` ${requester.label}` : ""}` +
          `${requester.cwd ? ` in ${requester.cwd}` : ""}`
        : "parent",
    ...(origin ? { origin } : {}),
  };
}

/** Append one JSON line. A failed write does not block the approval. */
export function appendAutoDecisionLog(file: string, record: AutoDecisionRecord) {
  try {
    mkdirSync(posixPath.dirname(file), { recursive: true, mode: 0o700 });
    const fd = openSync(file, "a", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Best effort only.
  }
}
