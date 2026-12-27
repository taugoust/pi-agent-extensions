export type GoalReviewReference = {
  id: string;
  goalId: string;
  taskId: string;
  childId: string;
  attempt: number;
  title: string;
  role: "source" | "deliverable";
  kind: "text" | "image" | "link";
  at: number;
  target: string;
  sha256?: string;
  bytes?: number;
  mime?: string;
  workerEpoch?: string;
  questionId?: string;
};

export type GoalReferenceRequest = {
  request_id: string;
  title: string;
  target: string;
  role: "source" | "deliverable";
};
export type WorkerReviewState = {
  entryId: string | null;
  childGoalId: string | null;
  childActivationId: string | null;
  revision: number | null;
  goal: { status: string } | null;
};
export type GoalReviewWorker = {
  sessionId: string;
  workerEpoch: string;
  register(
    request: GoalReferenceRequest,
    read: (path: string, signal?: AbortSignal) => Promise<{ isError?: boolean }>,
    signal?: AbortSignal,
  ): Promise<GoalReviewReference>;
};
export let goalReviewWorker: GoalReviewWorker | undefined;
export function installGoalReviewWorker(worker: GoalReviewWorker): () => void {
  goalReviewWorker = worker;
  return () => {
    if (goalReviewWorker === worker) goalReviewWorker = undefined;
  };
}
