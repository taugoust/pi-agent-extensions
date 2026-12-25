"""The parent Pi crashes and restarts while its worker runs. The worker's completion wakes the
new parent, and its result and reap still work."""

import threading
import time

from e2e import Hold, Outcome, Violation, completion_wake, launch, wait_gone, worker_pid


def run(world, args):
    parent = world.start_parent()
    release = threading.Event()
    agent = world.agent("w1").play([Hold(release, mark="up"), Outcome(summary="RESTART_DONE")])
    worker = launch(parent, "w1")
    pid = worker_pid(world, worker)
    agent.wait_mark("up")
    parent = world.restart_parent(hard=True)
    listed = parent.subagent(operation="list")
    if worker.job_id not in listed.text + str(listed.details):
        raise Violation("the restarted parent lost its background worker")
    since = time.time()
    release.set()
    completion_wake(parent, worker.job_id, since=since, timeout=90)
    result = parent.subagent(operation="result", job_id=worker.job_id)
    if result.is_error or "RESTART_DONE" not in result.text + str(result.details):
        raise Violation(f"the restarted parent can't read the result: {result!r}")
    if parent.subagent(operation="reap", job_id=worker.job_id).is_error:
        raise Violation("the restarted parent can't reap its worker")
    wait_gone(pid, 30, "the reaped worker to exit")
