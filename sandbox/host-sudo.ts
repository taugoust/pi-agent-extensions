// Root commands for supervised Pi, run on the host after the owner approves each one.
//
// The AgentSH command jail blocks setuid, so sudo fails there even after approval,
// and the policy denies it. The Pi process itself runs outside the jail, so this
// tool runs `sudo -n` from here. Every command asks the owner in the terminal, one
// prompt at a time, and runs only if the owner types the code the prompt shows, so
// keys meant for another dialog can't approve it. No model, classifier or parent
// agent can answer it, and there is no session-wide allow.
import { spawn, type ChildProcess } from "node:child_process";
import { randomInt } from "node:crypto";
import { hostname } from "node:os";
import { isAbsolute } from "node:path";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { maskKnownSecrets } from "../shared/redact-command.ts";
import { formatAccumulatedOutput, StringOutputAccumulator } from "./command-output.js";

// The same window AgentSH gives its approvals, after which they are denied.
const APPROVAL_WINDOW_MS = 60 * 60 * 1000;
// The whole command must fit in the dialog, one row per line, so what the owner reads
// is what runs and a wrapped line can't pass for a new one.
const MAX_COMMAND_CHARS = 2000;
const MAX_COMMAND_LINES = 20;
// Pi 1.10's input dialog takes 14 rows besides the command, and the footer up to 4.
const DIALOG_ROWS = 18;
// Pi draws a tab as three spaces and wraps two columns before the edge.
const TAB_WIDTH = 3;
const WRAP_MARGIN = 2;
// Control, format and other invisible characters could make the dialog show a
// different command, so only printable ASCII, tabs and newlines are shown.
const SHOWABLE = /^[\t\n\x20-\x7e]*$/;
const CODE_LETTERS = "abcdefghjkmnpqrstuvwxyz";
// Root's PATH, so nothing the sandbox can write is on it.
const ROOT_PATH = "/run/wrappers/bin:/run/current-system/sw/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const KILL_GRACE_MS = 5000;

const SudoParams = Type.Object({
  command: Type.String({ description: "Shell command to run as root" }),
  timeout: Type.Optional(
    Type.Number({
      exclusiveMinimum: 0,
      maximum: 86400,
      description: "Timeout in seconds (optional)",
    }),
  ),
});

/**
 * The absolute sudo path that the terminal pi sets in PI_AGENTSH_HOST_SUDO for local
 * sessions. Workers and Drafts never get the tool.
 */
export function hostSudoPath(env: Record<string, string | undefined> = process.env) {
  const sudo = env.PI_AGENTSH_HOST_SUDO;
  if (!sudo || !isAbsolute(sudo)) return undefined;
  if (env.PI_SUBAGENT_ID || env.AGENTSH_CHILD_CAPABILITY || env.PI_AUTO === "1") return undefined;
  return sudo;
}

export function registerHostSudo(pi: ExtensionAPI, sudo: string) {
  const host = hostname();
  const running = new Set<ChildProcess>();
  let prompts = Promise.resolve();
  pi.on("session_shutdown", () => {
    for (const child of running) child.kill("SIGTERM");
  });
  pi.registerTool({
    name: "sudo",
    label: "sudo",
    description:
      `Run a shell command as root on ${host}, outside the AgentSH sandbox. ` +
      "The owner approves each command before it runs. sudo in bash is blocked, " +
      "so use this instead, and only when root is needed. stdin is empty.",
    parameters: SudoParams,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const refuse = (text: string) => ({
        content: [{ type: "text" as const, text }],
        details: { approved: false },
        isError: true,
      });
      if (ctx.mode !== "tui") return refuse("Root commands need the owner at the terminal.");
      const command = params.command;
      const lines = command.split("\n");
      // Checked again before the prompt shows, since the terminal may have shrunk meanwhile.
      const fits = () =>
        SHOWABLE.test(command) &&
        command.length <= MAX_COMMAND_CHARS &&
        lines.length <= MAX_COMMAND_LINES &&
        lines.length + DIALOG_ROWS <= (process.stdout.rows || 24) &&
        lines.every(
          (line) =>
            line.replaceAll("\t", " ".repeat(TAB_WIDTH)).length <=
            (process.stdout.columns || 80) - WRAP_MARGIN,
        );
      const unfit = () =>
        refuse(
          "Root commands must be printable ASCII, tabs and newlines, with each line " +
            "fitting the terminal's width and all of it its height, at most " +
            `${MAX_COMMAND_LINES} lines and ${MAX_COMMAND_CHARS} characters. ` +
            "Put longer scripts in a file and run that.",
        );
      if (!fits()) return unfit();

      // One prompt at a time, and approval needs a fresh code typed in, so keys meant for
      // another dialog can't answer it.
      const code = Array.from(
        { length: 4 },
        () => CODE_LETTERS[randomInt(CODE_LETTERS.length)],
      ).join("");
      const expired = new AbortController();
      const ask = prompts.then(async () => {
        if (!fits()) return null;
        const timer = setTimeout(() => expired.abort(), APPROVAL_WINDOW_MS);
        try {
          return await ctx.ui.input(
            `Run as root on ${host}?\n\n${command}\n\nin ${ctx.cwd}\n\n` +
              `Type ${code} and press Enter to run it. Anything else doesn't run it.`,
            "",
            { signal: signal ? AbortSignal.any([signal, expired.signal]) : expired.signal },
          );
        } finally {
          clearTimeout(timer);
        }
      });
      prompts = ask.then(
        () => undefined,
        () => undefined,
      );
      const choice = await ask;
      if (signal?.aborted) throw new Error("Aborted");
      if (choice === null) return unfit();
      if (choice?.trim() !== code)
        return refuse(
          expired.signal.aborted
            ? "The owner didn't answer within an hour, so the command did not run."
            : "The owner declined. The command did not run.",
        );

      const output = new StringOutputAccumulator();
      const text = () => maskKnownSecrets(formatAccumulatedOutput(output.snapshot(), output));
      const child = spawn(sudo, ["-n", "--", "/bin/sh", "-c", command], {
        cwd: ctx.cwd,
        env: { ...process.env, PATH: ROOT_PATH },
        // A new session without a terminal, so sudo can't read or draw on Pi's. It gets no
        // SIGHUP when the terminal closes; Pi's shutdown stops it instead.
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      running.add(child);
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf-8");
        stream.on("data", (chunk: string) => {
          output.append(chunk);
          onUpdate?.({ content: [{ type: "text", text: text() }], details: undefined });
        });
      }
      // sudo passes SIGTERM on to the root command. If sudo itself doesn't exit, it is killed,
      // and the root command may keep running.
      let stopped: "aborted" | "timeout" | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let leftover = false;
      const stop = (reason: "aborted" | "timeout") => {
        stopped ??= reason;
        child.kill("SIGTERM");
        killTimer ??= setTimeout(() => {
          leftover = true;
          child.kill("SIGKILL");
        }, KILL_GRACE_MS);
      };
      const onAbort = () => stop("aborted");
      signal?.addEventListener("abort", onAbort, { once: true });
      const deadline =
        params.timeout === undefined
          ? undefined
          : setTimeout(() => stop("timeout"), params.timeout * 1000);
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          child.once("error", reject);
          child.once("exit", (code, exitSignal) => {
            // A root process left in the background can hold the pipes open. Stop reading
            // once the rest of sudo's output is in.
            const drained = setTimeout(() => {
              leftover = true;
              child.stdout.destroy();
              child.stderr.destroy();
              resolve({ code, signal: exitSignal });
            }, 1000);
            child.once("close", () => {
              clearTimeout(drained);
              resolve({ code, signal: exitSignal });
            });
          });
        },
      ).finally(() => {
        running.delete(child);
        signal?.removeEventListener("abort", onAbort);
        clearTimeout(deadline);
        clearTimeout(killTimer);
        output.finish();
      });
      const leftoverNote = "Processes this command started as root may still be running.";
      if (stopped === "aborted") throw new Error(leftover ? `Aborted. ${leftoverNote}` : "Aborted");
      const body = text().trimEnd() + (leftover ? `\n\n${leftoverNote}` : "");
      const details = { approved: true, exitCode: exit.code, signal: exit.signal };
      const failure =
        stopped === "timeout"
          ? `Command timed out after ${params.timeout} seconds`
          : exit.signal
            ? `Command was killed by ${exit.signal}`
            : exit.code !== 0
              ? `Command exited with code ${exit.code}`
              : undefined;
      if (failure)
        return {
          content: [{ type: "text", text: `${body}\n\n${failure}` }],
          details,
          isError: true,
        };
      return { content: [{ type: "text", text: body }], details, isError: false };
    },
  });
}
