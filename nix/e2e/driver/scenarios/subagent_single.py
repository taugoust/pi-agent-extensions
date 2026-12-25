"""Background single worker: launch, list, tasks, status, output, result, wake and reap."""

import threading
import time

from e2e import (Hold, Outcome, Tool, Violation, child_of, completion_wake, launch, wait_gone,
                 wait_status, worker_pid)


def run(world, args):
    parent = world.start_parent()
    release = threading.Event()
    world.agent("w1").play([
        Tool("notify_parent", {"message": "Scripted progress note"}, check=lambda r: r.ok),
        Hold(release),
        Outcome(),
    ])
    worker = launch(parent, "w1")
    pid = worker_pid(world, worker)
    wait_status(parent, worker, {"running"})
    for operation in ("output", "list", "tasks"):
        result = parent.subagent(operation=operation, **(
            {"job_id": worker.job_id} if operation == "output" else {}))
        if result.is_error:
            raise Violation(f"{operation} failed: {result.text[:300]}")
    if not child_of(parent.subagent(operation="list"), worker.child_id):
        raise Violation("list does not show the running worker")
    since = time.time()
    release.set()
    completion_wake(parent, worker.job_id, since=since)
    result = parent.subagent(operation="result", job_id=worker.job_id)
    if result.is_error or result.get("task_outcome", "state") != "delivered":
        raise Violation(f"result does not carry the delivered outcome: {result!r}")
    reap = parent.subagent(operation="reap", job_id=worker.job_id)
    if reap.is_error:
        raise Violation(f"reap failed: {reap.text[:300]}")
    wait_gone(pid, 30, "the reaped worker's Pi to exit")
    pane = (worker.launch.find("placement") or {}).get("paneId")
    if pane and pane in world.tmux("list-panes", "-a", "-F", "#{pane_id}"):
        raise Violation("the reaped worker's pane is still open")
    listed = child_of(parent.subagent(operation="list"), worker.child_id)
    if listed and not listed.get("reaped"):
        raise Violation(f"list still shows the reaped worker as {listed.get('status')}")
