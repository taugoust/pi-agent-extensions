"""A worker killed with SIGKILL is reported to its parent in time, and its task resumes."""

import os
import signal
import time

from e2e import (Await, Hang, Outcome, Violation, children, completion_wake, launch,
                 subagent_notice, wait_status, worker_pid)


def run(world, args):
    parent = world.start_parent()
    agent = world.agent("w1").play([
        Hang(),
        Await(lambda m: m.role == "user" and "AFTER_KILL" in m.text, "the resume", timeout=180,
              mark="resumed"),
        Outcome(),
    ])
    worker = launch(parent, "w1")
    pid = worker_pid(world, worker)
    agent.wait_mark("hang")
    wait_status(parent, worker, {"running"})
    since = time.time()
    os.kill(pid, signal.SIGKILL)
    # The parent learns about the dead worker without asking.
    parent.wait_wake(subagent_notice(worker.job_id, worker.child_id), "the lost-worker notice",
                     since=since)
    state = wait_status(parent, worker, {"failed", "exited", "lost", "cancelled", "crashed"},
                        timeout=30)
    if state == "running":
        raise Violation("a killed worker is still reported as running")
    resumed_at = time.time()
    resume = parent.subagent(operation="resume", task_id=worker.task_id,
                             message="AFTER_KILL continue.")
    if resume.is_error:
        raise Violation(f"resume of a killed worker failed: {resume.text[:300]}")
    agent.wait_mark("resumed", timeout=120)
    attempt = (children(resume) or [{}])[0].get("child_id")
    completion_wake(parent, resume.find("job_id") or worker.job_id, since=resumed_at,
                    child_id=attempt)
