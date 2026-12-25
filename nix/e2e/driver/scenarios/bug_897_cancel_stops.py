"""Cancelling a busy worker stops its Pi process at once, or says clearly that it could not."""

import time

from e2e import Hang, Violation, launch, pid_alive, wait_status, worker_pid

ISSUE = "#897"
STOP_DEADLINE = 15


def run(world, args):
    parent = world.start_parent()
    agent = world.agent("w1").play([Hang()])
    worker = launch(parent, "w1")
    pid = worker_pid(world, worker)
    agent.wait_mark("hang")
    wait_status(parent, worker, {"running"})
    cancel = parent.subagent(operation="cancel", job_id=worker.job_id)
    if cancel.is_error:
        raise Violation(f"cancel failed: {cancel.text[:300]}")
    if cancel.find("processes_still_running"):
        return  # Reported clearly, which the rule allows.
    deadline = time.monotonic() + STOP_DEADLINE
    while pid_alive(pid):
        if time.monotonic() > deadline:
            raise Violation(f"cancel reported success but the worker's Pi was still running "
                            f"{STOP_DEADLINE}s later")
        time.sleep(0.2)
