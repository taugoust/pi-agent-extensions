import type { QuietUpdate } from "../shared/quiet-state-contract.ts";
import { isWakeNotice } from "../shared/quiet-state-machine.ts";

/** How long a quiet note waits for its worker to settle or start another tool. */
export const TURN_END_NOTE_WAIT_MS = 120_000;

type Held = { update: QuietUpdate; at: number };
type Worker = { workerEpoch?: string; open: Set<string>; held: Held[]; sequence: number };

/** Worker events as the parent reads them from the worker's event log. */
export type WorkerEvent = { kind: string; sequence?: number; data?: any };

/**
 * Finds the worker notes that were the last thing a worker did in its turn.
 *
 * A note from notify_parent is recorded quietly when it arrives, as before. If no other tool
 * starts before the worker settles, the note was the turn's report, so it is returned once
 * with wake_parent set. A tool start after the note means it was mid-turn progress, so it
 * stays quiet. A note still undecided after TURN_END_NOTE_WAIT_MS wakes the parent anyway.
 * Only the decision about a note waits. Every other event is handled as it arrives.
 */
export class TurnEndNotes {
  private workers = new WeakMap<object, Worker>();
  private worker(child: object, workerEpoch?: string): Worker {
    let worker = this.workers.get(child);
    if (!worker || worker.workerEpoch !== workerEpoch) {
      worker = { workerEpoch, open: new Set(), held: [], sequence: 0 };
      this.workers.set(child, worker);
    }
    return worker;
  }
  /** Observes one worker event. The note update is the one already forwarded for it.
   * Returns the notes that now wake the parent. */
  observe(
    child: object,
    workerEpoch: string | undefined,
    event: WorkerEvent,
    now: number,
    note?: QuietUpdate,
  ): QuietUpdate[] {
    const worker = this.worker(child, workerEpoch);
    if (Number.isSafeInteger(event.sequence))
      worker.sequence = Math.max(worker.sequence, event.sequence!);
    if (event.kind === "conversation_tool_start") {
      worker.held = [];
      if (event.data?.name === "notify_parent") worker.open.add(String(event.data.toolCallId));
    } else if (event.kind === "conversation_tool_end") {
      worker.open.delete(String(event.data?.toolCallId));
    } else if (event.kind === "settled") {
      worker.open.clear();
      return this.release(worker, () => true);
    } else if (
      event.kind === "notification" &&
      note &&
      worker.open.size > 0 &&
      !isWakeNotice(note) &&
      note.requires_guidance !== true &&
      !note.admission_control &&
      !worker.held.some((held) => held.update.id === note.id)
    ) {
      worker.held.push({ update: note, at: now });
    }
    return [];
  }
  /** Notes that waited too long for their turn to end. */
  expired(child: object, workerEpoch: string | undefined, now: number): QuietUpdate[] {
    const worker = this.workers.get(child);
    if (!worker || worker.workerEpoch !== workerEpoch) return [];
    return this.release(worker, (held) => now - held.at >= TURN_END_NOTE_WAIT_MS);
  }
  private release(worker: Worker, due: (held: Held) => boolean): QuietUpdate[] {
    const released = worker.held.filter(due);
    worker.held = worker.held.filter((held) => !due(held));
    return released.map((held) => ({
      ...held.update,
      wake_parent: true,
      through_sequence: Math.max(held.update.through_sequence ?? 0, worker.sequence),
    }));
  }
}
