import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolveExecutable } from "./manager.ts";
import { pinRuntimePath } from "./runtime-path.ts";

/** Absolute python3 for the terminal helper; overrides the bundled one. */
export const TERMINAL_HELPER_PYTHON_ENV = "PI_BACKGROUND_JOB_PYTHON";

const helperScript = pinRuntimePath(
  new URL("./release-terminal.py", import.meta.url),
  "background-job terminal helper",
);
// Written by the Nix bundle with a store python3, so deployed hosts need none on PATH.
const bundledToolsPath = fileURLToPath(new URL("./runtime-tools.json", import.meta.url));

async function bundledPython(): Promise<string | undefined> {
  try {
    const tools = JSON.parse(await readFile(bundledToolsPath, "utf8"));
    return typeof tools?.python3 === "string" && tools.python3 ? tools.python3 : undefined;
  } catch {
    return undefined;
  }
}

async function pythonCandidates(environment: NodeJS.ProcessEnv): Promise<string[]> {
  const candidates: string[] = [];
  const configured = environment[TERMINAL_HELPER_PYTHON_ENV];
  if (configured) candidates.push(configured);
  const bundled = await bundledPython();
  if (bundled) candidates.push(bundled);
  // Source and development runs only.
  candidates.push("python3");
  return candidates;
}

/**
 * The command prefix that hands the pane terminal to the job, or undefined when no
 * python3 is available. Jobs then run as before, without a controlling terminal.
 */
export async function resolveTerminalHelper(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string[] | undefined> {
  let script: string;
  try {
    script = helperScript();
  } catch {
    return undefined;
  }
  for (const candidate of await pythonCandidates(environment)) {
    try {
      return [await resolveExecutable(candidate, environment), script];
    } catch {
      /* Try the next candidate. */
    }
  }
  return undefined;
}
