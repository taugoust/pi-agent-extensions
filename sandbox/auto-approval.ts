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
import { redactCommandLine } from "../shared/redact-command.ts";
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

/** Approval kinds that change policy or trust, not single accesses. */
const NEVER_AUTO_KINDS = new Set(["policy_overlay", "skillcheck", "package"]);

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

/** Policy rules about credentials, secrets and private material. */
const SENSITIVE_RULE = /credential|secret|ssh|private|env-file|proc-sensitive/i;

/**
 * Paths that hold credentials or run code later (persistence). Config roots
 * match `.config` and host variants such as `.config-<host>`.
 */
const PROTECTED_PATHS: RegExp[] = [
  /(^|\/)\.git\/hooks(\/|$)/,
  /(^|\/)\.git\/(.*\/)?config(\.worktree)?$/,
  /(^|\/)\.envrc$/,
  /(^|\/)\.env(\.[^/]*)?$/,
  /(^|\/)\.netrc$/,
  /(^|\/)\.git-credentials$/,
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.aws(\/|$)/,
  /(^|\/)\.config[^/]*\/gcloud(\/|$)/,
  /(^|\/)\.kube(\/|$)/,
  /(^|\/)\.gnupg(\/|$)/,
  /(^|\/)\.config[^/]*\/fish(\/|$)/,
  // Token and key stores of CLIs, package managers and agents.
  /(^|\/)gh\/hosts\.yml$/,
  /(^|\/)glab-cli(\/|$)/,
  /(^|\/)\.config[^/]*\/(hub|rclone|sops)(\/|$)/,
  /(^|\/)\.(npmrc|yarnrc\.yml|pypirc|pgpass|vault-token)$/,
  /(^|\/)\.cargo\/credentials(\.toml)?$/,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)\.password-store(\/|$)/,
  /(^|\/)\.local\/share\/keyrings(\/|$)/,
  /(^|\/)(auth|oauth|\.credentials)\.json$/,
  /(^|\/)(pi-|pi-codex-|codex-)?accounts\.json$/,
  new RegExp(
    String.raw`(^|\/)\.(bashrc|bash_profile|bash_login|bash_logout|profile|zshrc|zprofile|` +
      String.raw`zshenv|zlogin|zlogout|login|cshrc|tcshrc)$`,
  ),
];

/** Commands that change privileges. Matched by basename. */
const PRIVILEGE_COMMANDS = new Set([
  "sudo",
  "sudoedit",
  "su",
  "doas",
  "pkexec",
  "run0",
  "setpriv",
  "capsh",
  "chsh",
  "chfn",
  "passwd",
  "newgrp",
  "gpasswd",
]);

/**
 * Interactive shells. A pane running one may be at a prompt for anything, including a secret
 * read with `read -s`, so adopting it always goes to the user.
 */
const SHELL_COMMANDS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ash",
  "ksh",
  "mksh",
  "oksh",
  "pdksh",
  "yash",
  "csh",
  "tcsh",
  "nu",
  "nushell",
  "elvish",
  "xonsh",
  "pwsh",
  "powershell",
  "ion",
  "osh",
  "oil",
  "ysh",
  "rc",
  "es",
  "murex",
  "busybox",
]);

/** Programs that host interactive shells wherever they appear. */
const TERMINAL_HOSTS = new Set(["login", "tmux", "screen", "zellij", "byobu", "dtach", "abduco"]);

/** REPLs that read input whatever their arguments. */
const ALWAYS_REPLS = new Set([
  "ipython",
  "ipython3",
  "bpython",
  "ptpython",
  "irb",
  "pry",
  "ghci",
  "utop",
  "iex",
  "sqlite3",
  "mysql",
  "mariadb",
  "redis-cli",
  "mongo",
  "mongosh",
  "psql",
  "rlwrap",
]);

/** Interpreters that are REPLs when started without a script or code to run. */
const SCRIPT_REPLS = new RegExp(
  "^(?:" +
    [
      "python[0-9.]*",
      "pypy[0-9.]*",
      "node",
      "nodejs",
      "deno",
      "bun",
      "ruby",
      "perl",
      "lua[0-9.]*",
      "luajit",
      "r",
      "julia",
      "erl",
      "scala",
      "guile",
      "racket",
      "sbcl",
      "clojure",
      "clj",
      "ocaml",
      "php",
      "gjs",
      "tclsh",
      "wish",
      "octave",
      "swipl",
      "gforth",
      "ghc",
    ].join("|") +
    ")$",
);
const CODE_FLAGS = new Set(["-c", "-e", "-m", "-p", "--eval", "--print", "--command"]);
const INTERACTIVE_FLAGS = new Set(["-i", "--interactive", "-a"]);

/** Tools whose login or credential subcommands prompt for secrets. */
const LOGIN_TOOLS = new Set([
  "docker",
  "podman",
  "npm",
  "pnpm",
  "yarn",
  "gh",
  "glab",
  "az",
  "gcloud",
  "aws",
  "heroku",
  "vercel",
  "netlify",
  "firebase",
  "fly",
  "flyctl",
  "doctl",
  "wrangler",
  "huggingface-cli",
  "cargo",
]);
const LOGIN_WORDS = new Set(["login", "adduser", "auth", "configure", "credential"]);

/** Programs that prompt for passwords, passphrases or other secrets. */
const SECRET_PROMPT_COMMANDS = new Set([
  ...PRIVILEGE_COMMANDS,
  "ssh",
  "scp",
  "sftp",
  "mosh",
  "ssh-add",
  "ssh-keygen",
  "ssh-copy-id",
  "gpg",
  "gpg2",
  "gpg-agent",
  "op",
  "pass",
  "gopass",
  "passage",
  "age",
  "rage",
  "kinit",
  "vault",
  "bw",
  "rbw",
  "keepassxc-cli",
  "kpcli",
  "secret-tool",
  "systemd-ask-password",
  "cryptsetup",
  "read",
]);

/** Prompt words in a pane title or command line. */
const SECRET_PROMPT_TEXT = new RegExp(
  [
    String.raw`pass(?:word|phrase|code|wd)`,
    String.raw`\bpin\b`,
    "secret",
    String.raw`\btoken\b`,
    String.raw`\botp\b`,
    String.raw`\b2fa\b`,
    "one[- ]time",
    "verification code",
    // `read -s` and its option clusters such as `read -rs`.
    String.raw`\bread\s+(?:-\w*\s+)*-\w*s`,
  ].join("|"),
  "i",
);

function commandName(word: string) {
  return posixPath.basename(word.replace(/^["'-]+|["']+$/g, "")).toLowerCase();
}

function argvOf(line: string) {
  return line
    .split(/\s+/)
    .map((word) => word.replace(/^["']+|["']+$/g, ""))
    .filter(Boolean);
}

/** Why one command of a pane's foreground job is interactive, if it is. */
function interactiveReason(argv: string[]): string | undefined {
  const program = commandName(argv[0] || "");
  const args = argv.slice(1);
  const flag = (...names: string[]) => args.some((arg) => names.includes(arg));
  for (let index = 0; index < argv.length; index++) {
    const name = commandName(argv[index]!);
    if (TERMINAL_HOSTS.has(name) && (index === 0 || name !== "login"))
      return `runs ${name}, which hosts interactive shells`;
    if (!SHELL_COMMANDS.has(name)) continue;
    // A shell given a command string or a script runs it and exits; anything else is interactive,
    // wherever it appears, as in `docker exec -it box bash` or `ssh host zsh`.
    const rest = argv.slice(index + 1);
    const runs = rest.some((arg) => /^-[a-z]*c[a-z]*$/i.test(arg) || !arg.startsWith("-"));
    if (!runs) return `runs the interactive shell ${name}`;
  }
  if (program === "script") return "runs script, which records an interactive shell";
  if (
    ["docker", "podman", "nerdctl", "kubectl", "oc", "lxc", "incus"].includes(program) &&
    args.some((arg) => ["exec", "attach", "run", "shell", "console"].includes(arg)) &&
    args.some((arg) => /^-[a-z]*[it][a-z]*$/i.test(arg) || ["--interactive", "--tty"].includes(arg))
  )
    return `runs an interactive ${program} session`;
  if (
    (program === "nix" && ["shell", "develop"].includes(args[0] || "")) ||
    program === "nix-shell"
  ) {
    if (!flag("--command", "-c", "--run"))
      return `runs ${program} ${args[0] || ""} without a command`;
  }
  if (ALWAYS_REPLS.has(program)) return `runs the REPL ${program}`;
  if (SCRIPT_REPLS.test(program)) {
    const repl =
      flag(...INTERACTIVE_FLAGS) ||
      args[0] === "repl" ||
      (!args.some((arg) => CODE_FLAGS.has(arg)) && !args.some((arg) => !arg.startsWith("-")));
    if (repl) return `runs the REPL ${program}`;
  }
  return undefined;
}

/** Why one command of a pane's foreground job may prompt for a secret, if it may. */
function secretPromptReason(argv: string[]): string | undefined {
  const program = commandName(argv[0] || "");
  const args = argv.slice(1);
  for (const word of argv) {
    const name = commandName(word);
    if (SECRET_PROMPT_COMMANDS.has(name) || name.startsWith("pinentry") || name.includes("askpass"))
      return `runs ${name}, which may prompt for a secret`;
  }
  if (
    (program === "mysql" || program === "mariadb") &&
    args.some((arg) => arg.startsWith("-p") || arg.startsWith("--password"))
  )
    return `runs ${program} with a password prompt`;
  if (program === "psql") return "runs psql, which may prompt for a password";
  if (program === "git" && args.some((arg) => arg.startsWith("credential")))
    return "runs git credential, which may prompt for a secret";
  const login = LOGIN_TOOLS.has(program) && args.find((arg) => LOGIN_WORDS.has(arg));
  if (login) return `runs ${program} ${login}, which may prompt for a secret`;
  return undefined;
}

/**
 * Why a pane or process must go to the user, if it must. The command line of a pane lists every
 * process of its foreground job, separated by " | ", and any of them can make it interactive.
 */
function localNeverAutoReason(approval: ApprovalRequest): string | undefined {
  const fields = localApprovalSubject(approval);
  const kind = (approval.kind || "").trim().toLowerCase();
  const subject = kind === "pane" ? "pane" : "process";
  // The command lines, or the bare command name when AgentSH lists none.
  const lines = (text(fields.cmdline)?.split(" | ") ?? [text(fields.command)]).filter(
    (value): value is string => Boolean(value?.trim()),
  );
  if (!lines.length) return `the ${subject}'s command is unknown`;
  for (const line of lines) {
    const argv = argvOf(line);
    const reason = secretPromptReason(argv) || interactiveReason(argv);
    if (reason) return `the ${subject} ${reason}`;
  }
  for (const value of [...lines, text(fields.title)]) {
    if (value && SECRET_PROMPT_TEXT.test(value)) return `the ${subject} looks like a secret prompt`;
  }
  return undefined;
}

/** Cloud instance metadata services. */
const METADATA_DESTINATIONS = [
  "169.254.169.254",
  "169.254.170.2",
  "fd00:ec2::254",
  "metadata.google.internal",
  "metadata.azure.com",
];

type JsonObject = Record<string, unknown>;

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringList(value: unknown) {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function argsOf(approval: ApprovalRequest) {
  return stringList(approval.fields?.args);
}

/** The AgentSH origin of a request, or undefined when AgentSH did not send one. */
function originOf(approval: ApprovalRequest): ApprovalOrigin | undefined {
  const origin = approval.origin;
  return origin && typeof origin === "object" && !Array.isArray(origin) ? origin : undefined;
}

function approvalPath(approval: ApprovalRequest) {
  return text(approval.fields?.path) || text(approval.target);
}

/**
 * The other user whose home or scratch directory holds `path`, if any. Unknown
 * when the session user is unknown.
 */
function otherUserDirectory(path: string) {
  const match = /^\/(home|scratch)\/([^/]+)(\/|$)/.exec(path);
  const user = sessionUser();
  if (!match || !user || match[2] === user) return undefined;
  return `/${match[1]}/${match[2]}`;
}

/** Why a request must go to the user without a model call, if it must. */
export function neverAutoReason(approval: ApprovalRequest): string | undefined {
  const kind = (approval.kind || "").trim().toLowerCase();
  const rule = (approval.rule || "").trim();
  if (rule.toLowerCase().startsWith("base-")) return `base policy rule ${rule}`;
  if (NEVER_AUTO_KINDS.has(kind)) return `${kind} approvals go to the user`;
  if (!CLASSIFIABLE_KINDS.has(kind)) return `unsupported approval kind ${kind || "(none)"}`;
  if (isLocalApproval(approval)) return localNeverAutoReason(approval);
  if (SENSITIVE_RULE.test(rule)) return `sensitive rule ${rule}`;

  // Command words: the executable, its arguments and the displayed command line.
  const words =
    kind === "command"
      ? [approval.target, text(approval.fields?.command), ...argsOf(approval)]
          .filter((v): v is string => typeof v === "string")
          .flatMap((v) => v.split(/\s+/))
          .map((v) => v.replace(/^["']|["']$/g, ""))
          .filter(Boolean)
      : [];
  const paths =
    kind === "file" ? [approvalPath(approval), text(approval.fields?.scope_path)] : words;
  for (const candidate of paths) {
    if (!candidate) continue;
    const normalized = posixPath.normalize(candidate.replace(/\\/g, "/"));
    if (PROTECTED_PATHS.some((pattern) => pattern.test(normalized)))
      return `protected path ${candidate}`;
    const other = otherUserDirectory(normalized);
    if (other) return `another user's directory ${other}`;
  }
  for (const word of words) {
    const base = posixPath.basename(word);
    if (PRIVILEGE_COMMANDS.has(base)) return `privilege escalation command ${base}`;
  }
  const destinations = [
    approval.target,
    approval.fields?.host,
    approval.fields?.domain,
    approval.fields?.url,
    approval.fields?.address,
    ...(kind === "command" ? argsOf(approval) : []),
  ]
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.toLowerCase());
  for (const destination of METADATA_DESTINATIONS) {
    if (destinations.some((value) => value.includes(destination)))
      return `cloud metadata endpoint ${destination}`;
  }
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

/** Files git writes into the shared git dir when a linked worktree commits. */
function commonDirWriteAllowed(rel: string, worktreeNames: Set<string>) {
  if (/^(objects|refs|logs)(\/|$)/.test(rel)) return true;
  if (["packed-refs", "packed-refs.lock", "FETCH_HEAD", "ORIG_HEAD"].includes(rel)) return true;
  const match = /^worktrees\/([^/]+)(\/|$)/.exec(rel);
  return Boolean(match && worktreeNames.has(match[1]));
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
  /** Latest user message text in the session (untrusted). */
  latestUserMessage?: string;
};

type RuleApproval = { reason: string; resolution: ApprovalResolution };

function sessionCheckouts(fs: AutoApprovalFs, roots: string[]) {
  const checkouts: GitCheckout[] = [];
  for (const root of roots) {
    const checkout = findGitCheckout(fs, root);
    if (checkout && !checkouts.some((c) => c.root === checkout.root)) checkouts.push(checkout);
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
  const ownOnly = Boolean(context.requester.ownWorktreeOnly);
  const requester = context.requester.cwd ? findGitCheckout(fs, context.requester.cwd) : undefined;

  for (const checkout of sessionCheckouts(fs, context.workspaceRoots)) {
    for (const worktree of linkedWorktrees(fs, checkout.commonDir)) {
      if (!isUnder(path, worktree.root)) continue;
      if (hasGitSegment(path.slice(worktree.root.length))) continue;
      if (ownOnly && requester?.root !== worktree.root) continue;
      return once(`path is inside linked worktree ${worktree.root} of the session repository`);
    }
    if (checkout.linkedName && isUnder(path, checkout.commonDir)) {
      const sameRepo = requester?.commonDir === checkout.commonDir;
      if (ownOnly && !sameRepo) continue;
      const names = new Set(ownOnly ? [] : [checkout.linkedName]);
      if (requester?.linkedName && sameRepo) names.add(requester.linkedName);
      const rel = path.slice(checkout.commonDir.length + 1);
      if (commonDirWriteAllowed(rel, names))
        return once(`git metadata ${rel} of the session's worktree repository`);
    }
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
  latest_user_message?: string;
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

const USER_MESSAGE_LIMIT = 2000;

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
  const user = context.latestUserMessage?.trim();
  return {
    request: {
      kind: (approval.kind || "").trim(),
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
    latest_user_message: user
      ? user.length > USER_MESSAGE_LIMIT
        ? `${user.slice(0, USER_MESSAGE_LIMIT)}…`
        : user
      : undefined,
  };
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

type CacheEntry = { decision: "approve" | "ask"; reason: string };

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
    const cached = this.#cache.get(signature);
    if (cached?.decision === "approve")
      return withReason({
        action: "approve",
        source: "cache",
        reason: cached.reason,
        resolution: { decision: "approve", scope: "once" },
      });
    if (cached) return { action: "ask", source: "cache", reason: cached.reason };

    const verdict = await this.#classify(approval, context, signal);
    if (!verdict.failure) this.#cache.set(signature, verdict);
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
    if (!context.latestUserMessage?.trim())
      return { action: "ask", source: "never-auto", reason: "no user request to compare with" };
    // A denial or an earlier "ask" holds for retries and parallel requests of the same pane or
    // process. Approvals are never remembered.
    const signature = requestSignature(approval, context.requester.cwd);
    const cached = this.#cache.get(signature);
    if (cached?.decision === "ask")
      return { action: "ask", source: "cache", reason: cached.reason };
    const verdict = await this.#classify(approval, context, signal);
    if (verdict.decision === "ask" && !verdict.failure) this.#cache.set(signature, verdict);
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
    const ask = (reason: string, failure: ClassifierVerdict["failure"] = "infrastructure") => ({
      decision: "ask" as const,
      reason,
      failure,
    });
    const classify = this.#options.classify;
    if (!classify) return ask("no classifier is configured");
    const now = this.#now();
    const attempts = Math.max(1, this.#options.attempts?.() ?? 1);
    let deadline = now + this.#options.attemptTimeoutMs * attempts;
    const expires = approval.expires_at ? Date.parse(approval.expires_at) : NaN;
    if (Number.isFinite(expires)) {
      const latest = expires - (this.#options.expirySlackMs ?? 3000);
      if (latest - now < 1000) return ask("the approval expires too soon to classify");
      deadline = Math.min(deadline, latest);
    }

    let request: ClassifierRequest;
    try {
      request = classifierRequest(approval, context, this.#fs);
    } catch (error) {
      return ask(`classifier context failed: ${message(error)}`);
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    outer?.addEventListener("abort", abort, { once: true });
    if (outer?.aborted) abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ClassifierVerdict>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(ask("the classifier timed out"));
      }, deadline - now);
    });
    try {
      const verdict = await Promise.race([
        classify(request, { signal: controller.signal, deadline }).then(validVerdict),
        timeout,
      ]);
      return verdict;
    } catch (error) {
      return ask(`the classifier failed: ${message(error)}`);
    } finally {
      if (timer) clearTimeout(timer);
      outer?.removeEventListener("abort", abort);
    }
  }
}

function validVerdict(value: ClassifierVerdict): ClassifierVerdict {
  if (
    !value ||
    (value.decision !== "approve" && value.decision !== "ask") ||
    typeof value.reason !== "string"
  )
    return { decision: "ask", reason: "the classifier returned no decision", failure: "malformed" };
  return value;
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
  const args = stringList(origin.args)
    .slice(0, ARGS_LIMIT)
    .map((arg) => boundedText(arg));
  const cwd = text(origin.cwd);
  if (!command && !args.length && !cwd) return undefined;
  return {
    ...(command ? { command: boundedText(command) } : {}),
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
    target: approval.target || text(approval.fields?.path),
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
