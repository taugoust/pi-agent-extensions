#!/usr/bin/env node
// Runs one background job command through the AgentSH supervisor. The runner
// starts this client in place of `bash -c`, so the job's pane, logs, process
// identity and signals keep working while AgentSH owns the actual command tree.
import { readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { supervisorAuthenticationHeaders } from "./supervisor-auth.mjs";

const [, , jobDir] = process.argv;
if (!jobDir) {
  process.stderr.write("invalid supervised background-job client arguments\n");
  process.exit(125);
}

const requestPath = join(jobDir, "supervised-request.json");
const outcomePath = join(jobDir, "supervised-outcome.json");
const CANCEL_TIMEOUT_MS = 2_000;
const CANCEL_GRACE_MS = 10_000;

function writeOutcome(outcome) {
  const temporary = `${outcomePath}.tmp-${process.pid}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(outcome)}\n`, { mode: 0o600 });
    renameSync(temporary, outcomePath);
  } catch {}
}

function fail(reason, exitCode = 125) {
  process.stderr.write(`background-job: ${reason}\n`);
  writeOutcome({ reason: reason.slice(0, 1024) });
  process.exit(exitCode);
}

let spec;
try {
  spec = JSON.parse(readFileSync(requestPath, "utf8"));
} catch (error) {
  fail(`cannot read the supervised request: ${error?.message ?? error}`);
}
rmSync(requestPath, { force: true });
for (const field of ["socketPath", "sessionId", "requestId", "command"]) {
  if (typeof spec?.[field] !== "string" || !spec[field]) fail(`supervised request lacks ${field}`);
}

let authenticationHeaders;
try {
  authenticationHeaders = supervisorAuthenticationHeaders(spec);
} catch {
  fail("invalid supervisor transport authentication");
}
const toolPath = `/api/v1/sessions/${encodeURIComponent(spec.sessionId)}/tools/exec_bash`;
const body = JSON.stringify({
  request_id: spec.requestId,
  command: spec.command,
  ...(spec.cwd ? { cwd: spec.cwd } : {}),
  ...(spec.actor ? { actor: spec.actor } : {}),
  ...(spec.timeoutMs ? { timeout_ms: spec.timeoutMs } : {}),
  stream: true,
  background: true,
});

let cancelRequested = false;
let finished = false;

function post(path, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = request(
      {
        socketPath: spec.socketPath,
        host: "unix",
        path,
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(data)),
          ...authenticationHeaders,
        },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (raw.length < 4096) raw += chunk;
        });
        res.on("end", () => {
          let body;
          try {
            body = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode, body });
        });
        res.on("error", reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`${path} timed out`)));
    req.on("error", reject);
    req.end(data);
  });
}

const requestUrl = (action) => `${toolPath}/${encodeURIComponent(spec.requestId)}/${action}`;

// SIGUSR2 is the runner's kill request: cancel the request, which kills the group.
function requestCancel(signal) {
  if (cancelRequested || finished) return;
  cancelRequested = true;
  process.stderr.write(`background-job: ${signal} received, cancelling the supervised command\n`);
  void post(requestUrl("cancel"), { cause: "client_cancelled" }, CANCEL_TIMEOUT_MS).catch(
    () => undefined,
  );
  // AgentSH kills the group on cancel. If its final line never arrives, the
  // dropped connection below cancels the request as well.
  setTimeout(() => {
    if (finished) return;
    writeOutcome({ reason: `cancelled by ${signal}; the supervisor did not confirm in time` });
    process.exit(signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 137);
  }, CANCEL_GRACE_MS).unref();
}

// SIGINT and SIGTERM reach the supervised process group and the command decides what to do.
// The stream continues and ends with the command's own exit status.
function forwardSignal(signal) {
  if (finished) return;
  if (!spec.signal) return requestCancel(signal);
  void post(requestUrl("signal"), { signal }, CANCEL_TIMEOUT_MS).then(
    ({ status, body }) => {
      if (status >= 200 && status < 300 && body?.signalled === true) return;
      const reason = typeof body?.reason === "string" ? body.reason : `HTTP ${status}`;
      if (!finished)
        process.stderr.write(
          `background-job: the supervisor did not deliver ${signal}: ${reason}\n`,
        );
    },
    (error) => {
      if (!finished)
        process.stderr.write(
          `background-job: the supervisor did not deliver ${signal}: ${error.message}\n`,
        );
    },
  );
}
process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));
process.on("SIGUSR2", () => requestCancel("SIGUSR2"));

function text(value) {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  return JSON.stringify(value);
}

function failureReason(envelope) {
  const result = envelope?.result && typeof envelope.result === "object" ? envelope.result : {};
  const error = result.error && typeof result.error === "object" ? result.error : undefined;
  const outcome = result.outcome && typeof result.outcome === "object" ? result.outcome : {};
  const code = result.error_code || error?.code || outcome.code || envelope?.code;
  const message =
    result.error_message ||
    error?.message ||
    outcome.message ||
    (typeof envelope?.error === "string" ? envelope.error : "");
  const termination = result.termination_reason;
  const parts = [code, message, termination ? `termination: ${termination}` : ""].filter(Boolean);
  return parts.length ? `supervisor: ${parts.join(": ")}` : "";
}

function finish(envelope) {
  if (finished) return;
  finished = true;
  const result = envelope?.result && typeof envelope.result === "object" ? envelope.result : {};
  const exit = result.exit_code ?? result.exitCode;
  const reason = failureReason(envelope);
  const started = result.command_started ?? result.outcome?.command_started;
  if (envelope?.ok !== true || started === false || reason) {
    if (reason) process.stderr.write(`background-job: ${reason}\n`);
    writeOutcome({
      ...(reason ? { reason: reason.slice(0, 1024) } : {}),
      ...(started === false ? { commandStarted: false } : {}),
    });
  }
  const code = Number.isSafeInteger(exit) && exit >= 0 && exit <= 255 ? exit : 125;
  process.exitCode = envelope?.ok === true || code !== 0 ? code : 125;
}

const req = request(
  {
    socketPath: spec.socketPath,
    host: "unix",
    path: toolPath,
    method: "POST",
    headers: {
      Accept: "application/x-ndjson, application/json",
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(body)),
      ...authenticationHeaders,
    },
  },
  (res) => {
    const type = String(res.headers["content-type"] || "");
    res.setEncoding("utf8");
    if (!type.includes("ndjson")) {
      let raw = "";
      res.on("data", (chunk) => (raw += chunk));
      res.on("end", () => {
        let envelope;
        try {
          envelope = JSON.parse(raw);
        } catch {
          fail(`supervisor returned HTTP ${res.statusCode}: ${raw.trim().slice(0, 512)}`);
        }
        if (res.statusCode >= 200 && res.statusCode < 300 && envelope?.ok === true) {
          // A supervisor without streaming still returns the complete buffered output.
          process.stdout.write(text(envelope.result?.stdout));
          process.stderr.write(text(envelope.result?.stderr));
        }
        if (!failureReason(envelope) && !(envelope?.ok === true))
          envelope = { ...envelope, error: `HTTP ${res.statusCode}` };
        finish(envelope);
      });
      return;
    }
    let buffer = "";
    res.on("data", (chunk) => {
      buffer += chunk;
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          fail("supervisor sent a malformed stream line");
        }
        if (message.event === "stdout") process.stdout.write(text(message.data));
        else if (message.event === "stderr") process.stderr.write(text(message.data));
        else if (message.event === "output_dropped")
          process.stderr.write(
            `background-job: the supervisor dropped ${Number(message.bytes) || 0} bytes of ` +
              `${message.stream === "stderr" ? "stderr" : "stdout"} while the log fell behind\n`,
          );
        else if (message.event === "done") finish(message);
      }
    });
    res.on("end", () => {
      if (!finished)
        fail(cancelRequested ? "cancelled before the supervisor confirmed" : "stream ended early");
    });
    res.on("error", (error) => {
      if (!finished) fail(`supervisor stream failed: ${error.message}`);
    });
  },
);
req.on("error", (error) => {
  if (!finished) fail(`supervisor request failed: ${error.message}`);
});
req.end(body);
