// Private, identity-bound credentials for trusted host helpers, never guest commands.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import { piAutoGoalHostBinding } from "../shared/pi-auto-goal-host.ts";

function invalid() {
  const error = new Error("Invalid supervisor transport authentication");
  error.code = "supervisor_auth_invalid";
  return error;
}

function privateDirectory(directory) {
  const info = fs.lstatSync(directory);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0 ||
    fs.realpathSync(directory) !== directory
  )
    throw invalid();
}

export function saveSupervisorAuthentication(file, authentication) {
  privateDirectory(dirname(file));
  fs.writeFileSync(file, JSON.stringify(authentication), { mode: 0o600, flag: "wx" });
}

function loadAuthentication(file) {
  if (!isAbsolute(file)) throw invalid();
  privateDirectory(dirname(file));
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const info = fs.fstatSync(fd);
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      info.size > 16 * 1024
    )
      throw invalid();
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

/** No environment fallback: credentials belong to exactly this captured REST transport. */
export function supervisorAuthenticationHeaders(source) {
  try {
    const auth = source.authenticationPath
      ? loadAuthentication(source.authenticationPath)
      : source.authentication;
    if (
      !auth ||
      !isAbsolute(source.socketPath) ||
      auth.socketPath !== source.socketPath ||
      !source.sessionId ||
      auth.sessionId !== source.sessionId ||
      auth.generation !== source.generation ||
      auth.incarnationId !== source.incarnationId
    )
      throw invalid();
    const headers = auth.headers;
    const keys = Object.keys(headers ?? {});
    const parentHeader = "X-AgentSH-Detached-Control-Token";
    const childHeader = "X-AgentSH-Child-Capability";
    if (keys.length !== 1 || ![parentHeader, childHeader].includes(keys[0])) throw invalid();
    const token = headers[keys[0]];
    if (
      typeof token !== "string" ||
      !token ||
      token !== token.trim() ||
      token.length > 4096 ||
      /[\r\n]/.test(token)
    )
      throw invalid();
    if (keys[0] === childHeader && !/^[A-Za-z0-9_-]{43}$/.test(token)) throw invalid();
    const cap = process.env.AGENTSH_CHILD_CAPABILITY?.trim();
    const agentSHChild =
      cap ||
      process.env.AGENTSH_SUBAGENT_ID?.trim() ||
      Number(process.env.AGENTSH_SUBAGENT_DEPTH) > 0;
    const nativeChild = process.env.PI_SUBAGENT_ID?.trim();
    if (agentSHChild && (keys[0] !== childHeader || (cap && cap !== token))) throw invalid();
    if (nativeChild && !agentSHChild && keys[0] === parentHeader) {
      // A native Pi ID stays intact. Only its exact privately proven owned VM may use
      // a parent credential. The standalone helper has intentionally lost the env token.
      const owned = piAutoGoalHostBinding(process.env, undefined, token);
      if (
        !owned ||
        owned.socketPath !== auth.socketPath ||
        owned.sessionId !== auth.sessionId ||
        owned.generation !== auth.generation ||
        owned.incarnationId !== auth.incarnationId ||
        owned.tokenDigest !== createHash("sha256").update(token).digest("hex")
      )
        throw invalid();
    }
    return { [keys[0]]: token };
  } catch {
    // Do not surface credential contents or paths from JSON/parser/filesystem errors.
    throw invalid();
  }
}

// Capture the handoff identity, not a new server protocol. The server validates/rotates
// credentials; transport-only recovery may continue while this credential remains valid.
export function authenticationBinding(authentication) {
  return {
    socketPath: authentication.socketPath,
    sessionId: authentication.sessionId,
    ...(authentication.generation === undefined ? {} : { generation: authentication.generation }),
    ...(authentication.incarnationId === undefined
      ? {}
      : { incarnationId: authentication.incarnationId }),
  };
}
