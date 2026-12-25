"""Operations on a worker that status reports as still launching are not refused as
undelivered."""

import time

from e2e import Hold, Outcome, Violation, child_of, launch
import threading

ISSUE = "#906"


def run(world, args):
    # Slow worker startup, so the first operations meet a launching worker.
    world.tmux("set-environment", "-g", "PI_TUI_TEST_HEADLESS_START_DELAY_MS", "5000")
    parent = world.start_parent()
    release = threading.Event()
    world.agent("w1").play([Hold(release), Outcome()])
    worker = launch(parent, "w1")
    status = parent.subagent(operation="status", job_id=worker.job_id)
    state = (child_of(status, worker.child_id) or {}).get("status")
    if state not in {"pending", "launching"}:
        raise Violation(f"the fault was not injected: the worker was already {state}")
    failures = []
    for args in ({"operation": "prompt", "child_id": worker.child_id, "message": "Early steer."},
                 {"operation": "output", "job_id": worker.job_id},
                 {"operation": "result", "job_id": worker.job_id},
                 {"operation": "status", "job_id": worker.job_id}):
        result = parent.subagent(**args)
        if result.is_error:
            failures.append(f"{args['operation']}: {result.text[:200]}")
    cancel = parent.subagent(operation="cancel", job_id=worker.job_id)
    if cancel.is_error:
        failures.append(f"cancel: {cancel.text[:200]}")
    release.set()
    time.sleep(1)
    if failures:
        raise Violation("operations on a launching worker failed: " + "; ".join(failures))
