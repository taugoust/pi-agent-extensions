import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  AGENT_WORKFLOW_GROUP,
  initialState,
  isOwner,
  step,
  type WorkflowMutexOwner,
} from "./workflow-mutex-machine.ts";

export { AGENT_WORKFLOW_GROUP, type WorkflowMutexOwner };
export const WORKFLOW_MUTEX_CHANNEL = "workflow:mutex:v1";

interface WorkflowMutexAttemptV1 {
  session: object;
  group: string;
  busy: boolean;
}

export class WorkflowMutex {
  private state = initialState();
  private readonly pi: Pick<ExtensionAPI, "events">;

  constructor(pi: Pick<ExtensionAPI, "events">) {
    this.pi = pi;
    pi.events.on(WORKFLOW_MUTEX_CHANNEL, (payload) => {
      this.answer(payload);
    });
  }

  bindSession(session: object): void {
    this.state = step(this.state, { type: "bind", session }).state;
  }

  unbindSession(session: object): void {
    this.state = step(this.state, { type: "unbind", session }).state;
  }

  acquire(group = AGENT_WORKFLOW_GROUP): WorkflowMutexOwner | undefined {
    const { session, generation } = this.state;
    if (step(this.state, { type: "acquire", group }).rejection || !session) return undefined;
    const attempt: WorkflowMutexAttemptV1 = { session, group, busy: false };
    let emitted = false;
    try {
      this.pi.events.emit(WORKFLOW_MUTEX_CHANNEL, attempt);
      emitted = true;
    } catch {
      // An unsuccessful broadcast cannot grant ownership.
    }
    const owner = Symbol(group);
    const result = step(this.state, {
      type: "acquire-result",
      session,
      generation,
      group,
      observedSession: attempt.session,
      observedGroup: attempt.group,
      busy: attempt.busy,
      emitted,
      owner,
    });
    this.state = result.state;
    return result.rejection ? undefined : owner;
  }

  isOwner(owner: WorkflowMutexOwner | undefined, group = AGENT_WORKFLOW_GROUP): boolean {
    return isOwner(this.state, owner, group);
  }

  release(owner: WorkflowMutexOwner | undefined, group = AGENT_WORKFLOW_GROUP): void {
    this.state = step(this.state, { type: "release", owner, group }).state;
  }

  private answer(payload: unknown): void {
    try {
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
      const attempt = payload as Partial<WorkflowMutexAttemptV1>;
      const result = step(this.state, {
        type: "answer",
        session: attempt.session,
        group: attempt.group,
        busy: attempt.busy,
      });
      if (!result.rejection) attempt.busy = true;
    } catch {
      // Protocol listeners must ignore unusual objects without interrupting sibling listeners.
    }
  }
}
