/** Observation only. A stall never changes execution status or grants stop authority. */
export const JOB_STALL_MS = 5 * 60 * 1000;
export type ProgressSample = {
  identity: string;
  outputBytes: number;
  cpuUsec: number;
  outputVersion?: string;
  cpuEpoch?: string;
  cpuSource?: "command-process-tree" | "adopted-process-tree";
  cgroupCpuUsec?: number;
  cpuWaitedTicks?: number;
};
export type JobStall = ProgressSample & { since: number; observedAt: number; durationMs: number };
export type ProgressState = {
  sample?: ProgressSample;
  last?: ProgressSample;
  since?: number;
  reported?: boolean;
  stall?: JobStall;
  notify: boolean;
};

export function stepProgress(
  prior: ProgressState | undefined,
  sample: (Omit<ProgressSample, "cpuUsec"> & { cpuUsec?: number }) | undefined,
  now: number,
  thresholdMs = JOB_STALL_MS,
): ProgressState {
  const previous = prior?.sample ?? prior?.last;
  const changed =
    sample &&
    previous &&
    (previous.identity !== sample.identity ||
      previous.outputBytes !== sample.outputBytes ||
      previous.outputVersion !== sample.outputVersion ||
      (sample.cpuUsec !== undefined &&
        (previous.cpuUsec !== sample.cpuUsec ||
          previous.cpuEpoch !== sample.cpuEpoch ||
          previous.cpuWaitedTicks !== sample.cpuWaitedTicks)));
  // One notice per job run. Bursty builds go quiet again and again (#915).
  const reported = !!prior?.reported;
  if (!sample || sample.cpuUsec === undefined)
    return { last: changed ? undefined : previous, reported, notify: false };
  const known = sample as ProgressSample;
  const since = prior?.sample && !changed ? prior.since! : now;
  const stall =
    now - since >= thresholdMs
      ? (prior?.stall ?? { ...known, since, observedAt: now, durationMs: now - since })
      : undefined;
  return {
    sample: known,
    last: known,
    since,
    reported: reported || !!stall,
    stall,
    notify: !!stall && !reported,
  };
}

export type JobProgress = { job_id: string; status: string; stall?: JobStall };

export function waitingOnlyOnStalledJobs(
  active: boolean,
  waiting: boolean,
  jobs: JobProgress[],
): JobProgress[] {
  const live = jobs.filter((job) => ["running", "starting", "unavailable"].includes(job.status));
  return !active && waiting && live.length > 0 && live.every((job) => !!job.stall) ? live : [];
}
