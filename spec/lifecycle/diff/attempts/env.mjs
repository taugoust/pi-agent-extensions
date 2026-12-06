// The real harness behind the attempts adapter: an isolated Pi home, the driver process that
// plays the parent Pi, and ground truth about worker processes read from /proc.
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../../..");
export const pause = (ms) => new Promise((done) => setTimeout(done, ms));

// The Pi binary: LIFECYCLE_DIFF_PI, PI_TUI_TEST_PI, or the flake's pi package.
export function piBinary() {
  const configured = process.env.LIFECYCLE_DIFF_PI ?? process.env.PI_TUI_TEST_PI;
  if (configured) return realpathSync(configured);
  const built = spawnSync("nix", ["build", `${repo}#pi`, "--no-link", "--print-out-paths"], {
    encoding: "utf8",
  });
  if (built.status !== 0)
    throw new Error(`Set LIFECYCLE_DIFF_PI. nix build failed\n${built.stderr}`);
  return realpathSync(join(built.stdout.trim().split("\n").at(-1), "bin", "pi"));
}

// The directory of the @earendil-works/pi-coding-agent package inside a Pi build, or
// undefined for a compiled build. The hooks then use stand-ins for the parent process.
export function piModules(pi) {
  const lib = join(dirname(dirname(pi)), "lib", "node_modules");
  if (!existsSync(lib)) return undefined;
  for (const name of readdirSync(lib)) {
    const candidates = [join(lib, name), join(lib, name, "pi-coding-agent")];
    for (const dir of candidates) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
        if (pkg.name === "@earendil-works/pi-coding-agent") return dir;
      } catch {}
    }
  }
  return undefined;
}

// An isolated home: agent settings that load only the scripted provider and the questionnaire.
export function makeHome(pi) {
  const modules = piModules(pi);
  // Worker control sockets live under the root, and Unix socket paths are short. A nix shell's
  // TMPDIR is too deep, so prefer /tmp.
  const base = existsSync("/tmp") ? "/tmp" : tmpdir();
  const root = mkdtempSync(join(base, "lca-"));
  const agent = join(root, "agent");
  const home = join(root, "home");
  const cwd = join(root, "workspace");
  for (const dir of [agent, home, cwd]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(agent, "settings.json"),
    JSON.stringify({
      // The empty job controller stands in for background-job, which needs tmux. Without a
      // controller a worker refuses prepare_reap, so it could never seal.
      extensions: [
        join(here, "provider.ts"),
        join(repo, "questionnaire", "index.ts"),
        join(repo, "subagent", "tui-worker-test-empty-jobs.ts"),
      ],
      defaultProvider: "lifecycle-diff",
      defaultModel: "worker",
      retry: { enabled: false },
      compaction: { enabled: false },
      quietStartup: true,
      enableSkillCommands: false,
      defaultProjectTrust: "never",
    }),
  );
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TMPDIR: root,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    PI_TUI_WORKER_LAUNCHER: pi,
    PI_TUI_WORKER_LAUNCH_MODE: "none",
    ...(modules ? { ATTEMPTS_PI_MODULES: modules } : {}),
    NODE_OPTIONS: "",
  };
  return { root, cwd, env };
}

export function removeHome(home) {
  rmSync(home.root, { recursive: true, force: true });
}

// One parent Pi process. `request` sends a command and waits for its answer.
export class Driver {
  constructor(home, log) {
    const hooks = pathToFileURL(join(here, "hooks.mjs")).href;
    const register =
      "data:text/javascript," +
      encodeURIComponent(`import{register}from"node:module";register(${JSON.stringify(hooks)});`);
    this.child = spawn(
      process.execPath,
      [
        "--experimental-transform-types",
        "--no-warnings",
        "--import",
        register,
        join(here, "driver.ts"),
        join(home.root, "p"),
        home.cwd,
      ],
      { env: home.env, stdio: ["pipe", "pipe", "pipe"], cwd: home.cwd },
    );
    this.pending = new Map();
    this.next = 1;
    this.exited = new Promise((done) => this.child.once("exit", done));
    this.child.stderr.on("data", (chunk) => log?.(chunk.toString()));
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        log?.(line);
        return;
      }
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.ok) waiter.resolve(message.value);
      else waiter.reject(new Error(message.error));
    });
    this.child.once("exit", (code, signal) => {
      for (const waiter of this.pending.values())
        waiter.reject(new Error(`Parent process exited (${code ?? signal})`));
      this.pending.clear();
    });
  }

  request(cmd, args = {}, timeoutMs = 90_000) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Parent command ${cmd} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ id, cmd, ...args })}\n`);
    });
  }

  async crash() {
    this.child.kill("SIGKILL");
    await this.exited;
  }

  async stop() {
    try {
      await this.request("shutdown", {}, 60_000);
    } catch {}
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 5_000);
    await this.exited;
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- Ground truth
function stat(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    return text.slice(text.lastIndexOf(")") + 2).split(" ");
  } catch {
    return undefined;
  }
}

function alive(pid, token) {
  if (!Number.isSafeInteger(pid)) return false;
  const fields = stat(pid);
  if (!fields || fields[0] === "Z" || fields[0] === "X") return false;
  return token === undefined || `${pid}:${fields[19]}` === token;
}

export function readManifest(directory) {
  try {
    return JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  } catch {
    return undefined;
  }
}

export function readWorkerState(directory) {
  return JSON.parse(readFileSync(join(directory, "state.json"), "utf8"));
}

// A settled model move needs a new worker report and the parent's view of that same report.
// This checks freshness only. The caller still compares status and outcome against the model.
export function observedNewReport(child, state, previousReport) {
  return Boolean(
    !state.active &&
    state.lastReport &&
    state.lastReport !== previousReport &&
    child.report === state.lastReport,
  );
}

// Whether any process of the worker exists: the launcher or the Pi runtime it became.
export function workerAlive(directory) {
  const manifest = readManifest(directory);
  if (!manifest) return false;
  return (
    alive(manifest.processPid, manifest.processToken) ||
    alive(manifest.runtimePid, manifest.runtimeProcessToken)
  );
}

// SIGKILL the worker's process group. The launcher runs detached, so it leads its group.
export function killWorker(directory) {
  const manifest = readManifest(directory);
  if (!manifest) return false;
  for (const pid of [manifest.processPid, manifest.runtimePid]) {
    if (!Number.isSafeInteger(pid)) continue;
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {}
    }
  }
  return true;
}

// Every worker process this home started, found by the manifest env variable in /proc.
export function killAllWorkers(home) {
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const environ = readFileSync(`/proc/${entry}/environ`, "utf8");
      if (environ.includes(`PI_TUI_WORKER_MANIFEST=${home.root}`))
        process.kill(Number(entry), "SIGKILL");
    } catch {}
  }
}

// The provider reads the next numbered command file from the worker's directory.
export function writeCommand(directory, seq, command) {
  const file = join(directory, `diff-cmd-${seq}.json`);
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, JSON.stringify(command), { mode: 0o600 });
  renameSync(temporary, file);
}
