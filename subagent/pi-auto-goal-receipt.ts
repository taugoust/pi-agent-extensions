import { isAbsolute, resolve } from "node:path";
import { sameGoalWorker, type GoalWorkerIdentity } from "./goal-rpc.ts";
import { isPiAutoDraftId } from "./pi-auto-goal-environment.ts";

export type PiAutoRepositoryBinding = {
  name: string;
  /** Canonical host filesystem Git root; never a forge repository slug. */
  repository: string;
  assigned_branch: string;
  baseline_commit: string;
  forgeRepository?: string;
};

export type PiAutoWorkerManifest = {
  schema_version: 1;
  binding: {
    path: string;
    token: string;
    entryId: string;
    backend: "pi-auto";
    identity: GoalWorkerIdentity;
  };
  model: string;
  tools: string[];
  repos: string[];
  session_file: string;
  system_prompt_file?: string;
  receipt_path: string;
  resume_draft_id?: string;
};

type ImmutableRepositoryResult = PiAutoRepositoryBinding & { result_commit: string };
export type FinalRepositoryResult = ImmutableRepositoryResult & {
  intent: "applied" | "unchanged" | "discarded";
  published?: boolean;
};
export type PiAutoGoalStatus = {
  schema_version: 1;
  identity: GoalWorkerIdentity;
  entry_id: string;
  draft_id: string;
  status: "sealed" | "failed";
  sealed: boolean;
  summary: string;
  repositories: ImmutableRepositoryResult[];
  finalization: {
    complete: boolean;
    repositories: FinalRepositoryResult[];
    volume_deleted: boolean;
    artifacts_deleted: boolean;
    helper_released: boolean;
    teardown_verified: boolean;
  };
};

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max = 4096): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;
const gitSha = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(value);

function bindingKey(value: PiAutoRepositoryBinding) {
  return JSON.stringify([
    value.name,
    value.repository,
    value.assigned_branch,
    value.baseline_commit,
    value.forgeRepository,
  ]);
}
function resultKey(value: ImmutableRepositoryResult) {
  return JSON.stringify([
    value.name,
    value.repository,
    value.assigned_branch,
    value.baseline_commit,
    value.result_commit,
    value.forgeRepository,
  ]);
}

function validRepositoryBinding(value: unknown): value is PiAutoRepositoryBinding {
  if (!record(value)) return false;
  if (
    !text(value.name, 128) ||
    !text(value.repository) ||
    !isAbsolute(value.repository) ||
    resolve(value.repository) !== value.repository ||
    !text(value.assigned_branch, 512) ||
    !gitSha(value.baseline_commit) ||
    (value.forgeRepository !== undefined &&
      (!text(value.forgeRepository, 512) ||
        value.forgeRepository !== value.forgeRepository.toLowerCase()))
  )
    return false;
  return value.forgeRepository === undefined || text(value.forgeRepository, 512);
}

/** Validate the actual private launcher manifest against trusted TUI launch bindings. */
export function validatePiAutoWorkerManifest(
  value: unknown,
  identity: GoalWorkerIdentity,
  entryId: string,
  expected: {
    workerDirectory: string;
    sessionFile: string;
    repositories: PiAutoRepositoryBinding[];
    resumeDraftId?: string;
  },
): PiAutoWorkerManifest {
  const binding = record(value) ? value.binding : undefined;
  if (
    !record(value) ||
    value.schema_version !== 1 ||
    !record(binding) ||
    binding.entryId !== entryId ||
    binding.backend !== "pi-auto" ||
    !text(binding.path) ||
    !text(binding.token) ||
    !record(binding.identity) ||
    !sameGoalWorker(identity, binding.identity) ||
    !text(value.model, 512) ||
    !Array.isArray(value.tools) ||
    value.tools.some((tool) => typeof tool !== "string") ||
    !Array.isArray(value.repos) ||
    value.repos.some((repo) => typeof repo !== "string") ||
    !text(value.session_file) ||
    resolve(value.session_file) !== value.session_file ||
    !text(value.receipt_path) ||
    resolve(value.receipt_path) !== value.receipt_path ||
    (value.resume_draft_id !== undefined && !isPiAutoDraftId(value.resume_draft_id)) ||
    value.resume_draft_id !== expected.resumeDraftId
  )
    throw new Error("Pi Auto worker manifest identity or shape is invalid");
  const expectedReceipt = `${expected.workerDirectory}/pi-auto-goal-receipt.json`;
  if (
    value.session_file !== expected.sessionFile ||
    (value.system_prompt_file !== undefined &&
      value.system_prompt_file !== `${expected.workerDirectory}/system-prompt.txt`) ||
    value.receipt_path !== expectedReceipt ||
    !Array.isArray(expected.repositories) ||
    expected.repositories.length < 1 ||
    expected.repositories.length > 32
  )
    throw new Error("Pi Auto worker manifest paths or trusted repository bindings changed");
  const repos = value.repos as string[];
  const expectedRepos = expected.repositories.map((repo) => repo.repository);
  if (
    repos.length !== expectedRepos.length ||
    new Set(repos).size !== repos.length ||
    repos.some((repo, index) => repo !== expectedRepos[index])
  )
    throw new Error("Pi Auto worker manifest repository scope changed");
  if (new Set(expected.repositories.map(bindingKey)).size !== expected.repositories.length)
    throw new Error("Trusted Pi Auto launch record contains duplicate repository bindings");
  return value as unknown as PiAutoWorkerManifest;
}

/** Verify the first durable seal receipt before host Apply is allowed to begin. */
export function verifyPiAutoGoalSeal(
  manifestValue: unknown,
  statusValue: unknown,
  identity: GoalWorkerIdentity,
  entryId: string,
  expected: {
    workerDirectory: string;
    sessionFile: string;
    repositories: PiAutoRepositoryBinding[];
    resumeDraftId?: string;
  },
  options: { allowFailedSealed?: boolean } = {},
): ImmutableRepositoryResult[] {
  const manifest = validatePiAutoWorkerManifest(manifestValue, identity, entryId, expected);
  if (
    !record(statusValue) ||
    statusValue.schema_version !== 1 ||
    statusValue.entry_id !== entryId ||
    !isPiAutoDraftId(statusValue.draft_id) ||
    !record(statusValue.identity) ||
    !sameGoalWorker(identity, statusValue.identity) ||
    (manifest.resume_draft_id !== undefined && statusValue.draft_id !== manifest.resume_draft_id) ||
    (statusValue.status !== "sealed" &&
      !(options.allowFailedSealed === true && statusValue.status === "failed")) ||
    statusValue.sealed !== true ||
    !Array.isArray(statusValue.repositories)
  )
    throw new Error("Pi Auto Draft seal receipt is missing, failed, or stale");
  const expectedByName = new Map(expected.repositories.map((repo) => [repo.name, repo]));
  const seen = new Set<string>();
  const results: ImmutableRepositoryResult[] = [];
  for (const row of statusValue.repositories) {
    if (
      !record(row) ||
      !text(row.name, 128) ||
      !text(row.repository) ||
      !text(row.assigned_branch, 512) ||
      !gitSha(row.baseline_commit) ||
      !gitSha(row.result_commit)
    )
      throw new Error("Pi Auto seal receipt has invalid repository metadata");
    const expectedRepo = expectedByName.get(row.name);
    if (
      !expectedRepo ||
      seen.has(row.name) ||
      row.repository !== expectedRepo.repository ||
      row.assigned_branch !== expectedRepo.assigned_branch ||
      row.baseline_commit !== expectedRepo.baseline_commit
    )
      throw new Error("Pi Auto seal receipt repository or baseline changed");
    seen.add(row.name);
    results.push({ ...expectedRepo, result_commit: row.result_commit });
  }
  if (seen.size !== expectedByName.size)
    throw new Error("Pi Auto seal receipt omitted an assigned repository");
  return results;
}

/** Verify teardown only; authenticated UI override may accept an applied or discarded Draft. */
export function verifyPiAutoGoalCleanup(
  manifestValue: unknown,
  statusValue: unknown,
  identity: GoalWorkerIdentity,
  entryId: string,
  expected: {
    workerDirectory: string;
    sessionFile: string;
    repositories: PiAutoRepositoryBinding[];
    resumeDraftId?: string;
  },
): FinalRepositoryResult[] {
  const sealed = verifyPiAutoGoalSeal(manifestValue, statusValue, identity, entryId, expected, {
    allowFailedSealed: true,
  });
  if (!record(statusValue) || !record(statusValue.finalization))
    throw new Error("Pi Auto finalization receipt is missing");
  const finalization = statusValue.finalization;
  const rows = finalization.repositories as unknown[];
  if (
    finalization.complete !== true ||
    finalization.volume_deleted !== true ||
    finalization.artifacts_deleted !== true ||
    finalization.helper_released !== true ||
    finalization.teardown_verified !== true ||
    !Array.isArray(rows) ||
    rows.length !== sealed.length
  )
    throw new Error("Pi Auto volume, artifacts, helper or teardown cleanup is unverified");
  const sealedByName = new Map(sealed.map((repo) => [repo.name, repo]));
  const seen = new Set<string>();
  const result: FinalRepositoryResult[] = [];
  for (const row of rows) {
    if (
      !record(row) ||
      !text(row.name, 128) ||
      !["applied", "unchanged", "discarded"].includes(String(row.intent)) ||
      (row.published !== undefined && typeof row.published !== "boolean")
    )
      throw new Error("Pi Auto cleanup receipt has invalid per-repository action metadata");
    const sealedRepo = sealedByName.get(row.name);
    if (
      !sealedRepo ||
      seen.has(row.name) ||
      row.repository !== sealedRepo.repository ||
      row.assigned_branch !== sealedRepo.assigned_branch ||
      row.baseline_commit !== sealedRepo.baseline_commit ||
      row.result_commit !== sealedRepo.result_commit
    )
      throw new Error("Pi Auto cleanup receipt changed or omitted sealed repository evidence");
    seen.add(row.name);
    result.push({
      ...sealedRepo,
      intent: row.intent as FinalRepositoryResult["intent"],
      ...(typeof row.published === "boolean" ? { published: row.published } : {}),
    });
  }
  if (seen.size !== sealed.length)
    throw new Error("Pi Auto cleanup receipt omitted a sealed repository");
  return result;
}

/** Stop evidence is backend-specific. A sealed receipt proves a resumable stopped
 * VM; a failed unsealed receipt is stop proof only after fully verified Discard.
 * Neither case grants Apply, publishing or successful Goal completion authority.
 */
export function verifyPiAutoGoalStopped(
  manifestValue: unknown,
  statusValue: unknown,
  identity: GoalWorkerIdentity,
  entryId: string,
  expected: {
    workerDirectory: string;
    sessionFile: string;
    repositories: PiAutoRepositoryBinding[];
    resumeDraftId?: string;
  },
): "sealed" | "discarded-failure" {
  if (record(statusValue) && statusValue.sealed === true) {
    verifyPiAutoGoalSeal(manifestValue, statusValue, identity, entryId, expected, {
      allowFailedSealed: true,
    });
    if (
      !record(statusValue.lifecycle) ||
      statusValue.lifecycle.microvm_stopped !== true ||
      typeof statusValue.lifecycle.artifacts_retained !== "boolean" ||
      !record(statusValue.finalization) ||
      typeof statusValue.finalization.complete !== "boolean"
    )
      throw new Error("Pi Auto receipt does not prove that the exact VM stopped");
    if (statusValue.finalization.complete === true)
      verifyPiAutoGoalCleanup(manifestValue, statusValue, identity, entryId, expected);
    else if (statusValue.lifecycle.artifacts_retained !== true)
      throw new Error("Stopped Pi Auto Draft has neither retained artifacts nor verified cleanup");
    return "sealed";
  }
  const manifest = validatePiAutoWorkerManifest(manifestValue, identity, entryId, expected);
  if (
    !record(statusValue) ||
    statusValue.schema_version !== 1 ||
    statusValue.entry_id !== entryId ||
    !record(statusValue.identity) ||
    !sameGoalWorker(identity, statusValue.identity) ||
    !isPiAutoDraftId(statusValue.draft_id) ||
    (manifest.resume_draft_id !== undefined && statusValue.draft_id !== manifest.resume_draft_id) ||
    statusValue.status !== "failed" ||
    statusValue.sealed !== false ||
    typeof statusValue.summary !== "string" ||
    statusValue.summary.length > 6000 ||
    !record(statusValue.lifecycle) ||
    statusValue.lifecycle.microvm_stopped !== false ||
    statusValue.lifecycle.artifacts_retained !== false ||
    !record(statusValue.finalization) ||
    !Array.isArray(statusValue.repositories)
  )
    throw new Error("Pi Auto failed-bootstrap stop receipt is missing, incomplete, or stale");
  const finalization = statusValue.finalization;
  for (const key of [
    "complete",
    "volume_deleted",
    "artifacts_deleted",
    "helper_released",
    "teardown_verified",
  ])
    if (finalization[key] !== true)
      throw new Error("Pi Auto failed-bootstrap helper, relay, volume or VM cleanup is unverified");
  const validate = (rows: unknown, finalized: boolean) => {
    if (!Array.isArray(rows) || rows.length !== expected.repositories.length)
      throw new Error("Pi Auto failed-bootstrap cleanup omitted its repository roster");
    const seen = new Set<string>();
    for (const row of rows) {
      if (!record(row) || typeof row.name !== "string")
        throw new Error("Pi Auto failed-bootstrap cleanup repository is invalid");
      const pinned = expected.repositories.find((repo) => repo.name === row.name);
      if (
        !pinned ||
        seen.has(row.name) ||
        row.repository !== pinned.repository ||
        row.assigned_branch !== pinned.assigned_branch ||
        row.baseline_commit !== pinned.baseline_commit ||
        row.result_commit !== null ||
        (row.forgeRepository !== undefined && row.forgeRepository !== pinned.forgeRepository) ||
        (row.published !== undefined && row.published !== false) ||
        (row.intent !== undefined && row.intent !== null && row.intent !== "discarded") ||
        (finalized && (row.intent !== "discarded" || row.published !== false))
      )
        throw new Error("Pi Auto failed-bootstrap cleanup changed ownership or invented output");
      seen.add(row.name);
    }
  };
  validate(statusValue.repositories, false);
  validate(finalization.repositories, true);
  return "discarded-failure";
}

/** Accept only a sealed, fully enumerated Draft with no Apply/discard intent yet. */
export function verifyPiAutoUnappliedDraft(
  statusValue: unknown,
  sealed: readonly ImmutableRepositoryResult[],
): string {
  if (!record(statusValue) || !isPiAutoDraftId(statusValue.draft_id))
    throw new Error("Unapplied Pi Auto Draft session identity is invalid");
  const finalization = statusValue.finalization;
  if (
    !["sealed", "failed"].includes(String(statusValue.status)) ||
    statusValue.sealed !== true ||
    !record(finalization) ||
    finalization.complete !== false ||
    finalization.volume_deleted !== false ||
    finalization.artifacts_deleted !== false ||
    finalization.helper_released !== false ||
    finalization.teardown_verified !== false ||
    !Array.isArray(finalization.repositories) ||
    finalization.repositories.length !== sealed.length
  )
    throw new Error("Pi Auto prior Draft is not an unapplied sealed Draft");
  const expected = new Map(sealed.map((repo) => [repo.name, repo]));
  const seen = new Set<string>();
  for (const candidate of finalization.repositories) {
    if (!record(candidate) || typeof candidate.name !== "string")
      throw new Error("Pi Auto unapplied Draft repository list is invalid");
    const repo = expected.get(candidate.name);
    if (
      !repo ||
      seen.has(candidate.name) ||
      candidate.repository !== repo.repository ||
      candidate.assigned_branch !== repo.assigned_branch ||
      candidate.baseline_commit !== repo.baseline_commit ||
      candidate.result_commit !== repo.result_commit ||
      candidate.intent !== null ||
      candidate.published !== false
    )
      throw new Error("Pi Auto prior Draft has changed repository or Apply state");
    seen.add(candidate.name);
  }
  if (seen.size !== expected.size)
    throw new Error("Pi Auto prior Draft omitted repository Apply state");
  return statusValue.draft_id;
}

/** Validate fresh wrapper status against its launch-time repository bindings and exact identity. */
export function verifyPiAutoGoalStatus(
  manifestValue: unknown,
  statusValue: unknown,
  identity: GoalWorkerIdentity,
  entryId: string,
  expected: {
    workerDirectory: string;
    sessionFile: string;
    repositories: PiAutoRepositoryBinding[];
  },
): { requiresPrs: boolean; repositories: FinalRepositoryResult[] } {
  const manifest = validatePiAutoWorkerManifest(manifestValue, identity, entryId, expected);
  if (
    !record(statusValue) ||
    statusValue.schema_version !== 1 ||
    statusValue.entry_id !== entryId ||
    !isPiAutoDraftId(statusValue.draft_id) ||
    !record(statusValue.identity) ||
    !sameGoalWorker(identity, statusValue.identity) ||
    statusValue.status !== "sealed" ||
    statusValue.sealed !== true ||
    typeof statusValue.summary !== "string" ||
    statusValue.summary.length > 6000 ||
    !Array.isArray(statusValue.repositories) ||
    !record(statusValue.finalization)
  )
    throw new Error("Pi Auto Draft status is missing, failed, or stale");

  const finalization = statusValue.finalization;
  const sealedRepositories = statusValue.repositories as unknown[];
  const finalizedRepositories = finalization.repositories as unknown[];
  if (
    finalization.complete !== true ||
    finalization.volume_deleted !== true ||
    finalization.artifacts_deleted !== true ||
    finalization.helper_released !== true ||
    finalization.teardown_verified !== true ||
    !Array.isArray(finalizedRepositories) ||
    sealedRepositories.length !== expected.repositories.length ||
    finalizedRepositories.length !== expected.repositories.length
  )
    throw new Error("Pi Auto Apply or exact cleanup receipt is incomplete");

  const expectedByName = new Map(expected.repositories.map((repo) => [repo.name, repo]));
  const validateSealedRows = (rows: unknown[]) => {
    const seen = new Set<string>();
    const results: ImmutableRepositoryResult[] = [];
    for (const row of rows) {
      if (
        !record(row) ||
        !text(row.name, 128) ||
        !text(row.repository) ||
        !text(row.assigned_branch, 512) ||
        !gitSha(row.baseline_commit) ||
        !gitSha(row.result_commit)
      )
        throw new Error("Pi Auto status has invalid sealed repository evidence");
      const expectedRepo = expectedByName.get(row.name);
      if (
        !expectedRepo ||
        seen.has(row.name) ||
        row.repository !== expectedRepo.repository ||
        row.assigned_branch !== expectedRepo.assigned_branch ||
        row.baseline_commit !== expectedRepo.baseline_commit ||
        (row.forgeRepository !== undefined && row.forgeRepository !== expectedRepo.forgeRepository)
      )
        throw new Error("Pi Auto status repository membership or launch baseline changed");
      seen.add(row.name);
      results.push({
        ...expectedRepo,
        result_commit: row.result_commit,
      });
    }
    if (seen.size !== expectedByName.size)
      throw new Error("Pi Auto status omitted an assigned repository");
    return results;
  };
  const sealed = validateSealedRows(sealedRepositories);
  const finalized = validateSealedRows(finalizedRepositories);
  if (sealed.map(resultKey).sort().join("\n") !== finalized.map(resultKey).sort().join("\n"))
    throw new Error("Pi Auto finalization changed immutable repository result evidence");

  const finalByName = new Map<string, FinalRepositoryResult>();
  for (const row of finalizedRepositories) {
    if (
      !record(row) ||
      !["applied", "unchanged", "discarded"].includes(String(row.intent)) ||
      (row.published !== undefined && typeof row.published !== "boolean")
    )
      throw new Error("Pi Auto finalization has invalid per-repository action evidence");
    const sealedRow = sealed.find((item) => item.name === row.name);
    if (!sealedRow) throw new Error("Pi Auto finalization contains an unknown repository");
    if (row.intent === "discarded") throw new Error("Pi Auto Draft repository was discarded");
    const changed = sealedRow.baseline_commit !== sealedRow.result_commit;
    if (changed && row.intent !== "applied")
      throw new Error("Changed Pi Auto repository was not applied by the host");
    if (
      !changed &&
      row.intent === "unchanged" &&
      sealedRow.result_commit !== sealedRow.baseline_commit
    )
      throw new Error("Pi Auto unchanged repository does not match its baseline");
    finalByName.set(row.name as string, {
      ...sealedRow,
      intent: row.intent as FinalRepositoryResult["intent"],
      ...(typeof row.published === "boolean" ? { published: row.published } : {}),
    });
  }
  const repositories = [...finalByName.values()];
  if (repositories.length !== expected.repositories.length)
    throw new Error("Pi Auto finalization omitted an assigned repository");
  return {
    requiresPrs: repositories.some((repo) => repo.result_commit !== repo.baseline_commit),
    repositories,
  };
}
