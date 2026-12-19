import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Configure the same jiti module instance as the runtime under test. */
export async function goalStateFixture(jiti, sourceRoot = new URL("../", import.meta.url)) {
  const root = mkdtempSync(join(tmpdir(), "goal-state-fixture-"));
  const path = sourceRoot instanceof URL ? fileURLToPath(sourceRoot) : sourceRoot;
  const { configureGoalBackend } = await jiti.import(join(path, "shared/goal-backend-settings.ts"));
  const { goalSessionBranch } = await jiti.import(join(path, "shared/goal-session-state.ts"));
  configureGoalBackend({ taskData: join(root, "tasks") });
  process.once("exit", () => rmSync(root, { recursive: true, force: true }));
  return (entries) => goalSessionBranch({ getBranch: () => entries });
}
