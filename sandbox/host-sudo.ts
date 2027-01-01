// Root commands for supervised Pi, run on the host after the owner approves each one.
//
// The AgentSH command jail blocks setuid, so sudo fails there even after approval,
// and the policy denies it. The Pi process itself runs outside the jail, so this
// tool runs `sudo -n` from here. Every command asks the owner through Pi's own
// dialog, which no model, classifier or parent agent can answer. There is no
// session-wide allow.
import { spawn } from "node:child_process";
import { hostname } from "node:os";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { maskKnownSecrets } from "../shared/redact-command.ts";
import { StringOutputAccumulator } from "./command-output.js";

// The same window AgentSH gives its approvals, after which they are denied.
const APPROVAL_WINDOW_MS = 60 * 60 * 1000;

const SudoParams = Type.Object({
  command: Type.String({ description: "Shell command to run as root" }),
  timeout: Type.Optional(
    Type.Number({ exclusiveMinimum: 0, description: "Timeout in seconds (optional)" }),
  ),
});

/** The terminal pi sets PI_AGENTSH_HOST_SUDO=1 for local sessions. Workers never get the tool. */
export function hostSudoEnabled(env: Record<string, string | undefined> = process.env) {
  return (
    env.PI_AGENTSH_HOST_SUDO === "1" &&
    !env.PI_SUBAGENT_ID &&
    !env.AGENTSH_CHILD_CAPABILITY &&
    env.PI_AUTO !== "1"
  );
}

export function registerHostSudo(pi: ExtensionAPI, sudo = "sudo") {
  const host = hostname();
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
      if (!ctx.hasUI) return refuse("No one can approve root commands in this session.");
      const expired = new AbortController();
      const timer = setTimeout(() => expired.abort(), APPROVAL_WINDOW_MS);
      const approved = await ctx.ui
        .confirm(`Run as root on ${host}?`, `${params.command}\n\nin ${ctx.cwd}`, {
          signal: signal ? AbortSignal.any([signal, expired.signal]) : expired.signal,
        })
        .finally(() => clearTimeout(timer));
      if (signal?.aborted) throw new Error("Aborted");
      if (!approved)
        return refuse(
          expired.signal.aborted
            ? "The owner didn't answer within an hour, so the command did not run."
            : "The owner declined. The command did not run.",
        );

      const output = new StringOutputAccumulator();
      const text = () => maskKnownSecrets(output.snapshot().content);
      const child = spawn(sudo, ["-n", "--", "/bin/sh", "-c", params.command], {
        cwd: ctx.cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const append = (chunk: Buffer) => {
        output.append(chunk.toString("utf-8"));
        onUpdate?.({ content: [{ type: "text", text: text() }], details: undefined });
      };
      child.stdout.on("data", append);
      child.stderr.on("data", append);
      // sudo passes SIGTERM on to the root command.
      let stopped: "aborted" | "timeout" | undefined;
      const stop = (reason: "aborted" | "timeout") => {
        stopped ??= reason;
        child.kill("SIGTERM");
      };
      const onAbort = () => stop("aborted");
      signal?.addEventListener("abort", onAbort, { once: true });
      const deadline =
        params.timeout === undefined
          ? undefined
          : setTimeout(() => stop("timeout"), params.timeout * 1000);
      const exitCode = await new Promise<number>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, sig) => resolve(code ?? (sig ? 128 : 1)));
      }).finally(() => {
        signal?.removeEventListener("abort", onAbort);
        clearTimeout(deadline);
        output.finish();
      });
      if (stopped === "aborted") throw new Error("Aborted");
      const body = text().trimEnd() || "(no output)";
      const details = { approved: true, exitCode };
      if (stopped === "timeout")
        return {
          content: [
            { type: "text", text: `${body}\n\nCommand timed out after ${params.timeout} seconds` },
          ],
          details,
          isError: true,
        };
      if (exitCode !== 0)
        return {
          content: [{ type: "text", text: `${body}\n\nCommand exited with code ${exitCode}` }],
          details,
          isError: true,
        };
      return { content: [{ type: "text", text: body }], details, isError: false };
    },
  });
}
