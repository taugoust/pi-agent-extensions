"""Cancel a busy worker, resume its task as a new attempt, then reap it."""

import time

from e2e import (Await, Hang, Outcome, Violation, child_of, children, completion_wake, launch,
                 pid_alive,
                 wait_gone, wait_status, wait_until, worker_pid)


def run(world, args):
    parent = world.start_parent()
    agent = world.agent("w1").play([
        Hang(),
        Await(lambda m: m.role == "user" and "RESUME_TOKEN" in m.text, "the resume message",
              timeout=180, mark="resumed"),
        Outcome(summary="Resumed attempt finished."),
    ])
    worker = launch(parent, "w1")
    pid = worker_pid(world, worker)
    agent.wait_mark("hang")
    wait_status(parent, worker, {"running"})
    cancel = parent.subagent(operation="cancel", job_id=worker.job_id)
    if cancel.is_error:
        raise Violation(f"cancel failed: {cancel.text[:300]}")
    state = wait_status(parent, worker, {"cancelled", "exited", "failed"}, timeout=60)
    if state != "cancelled":
        raise Violation(f"a cancelled worker reports {state}")
    wait_gone(pid, 30, "the cancelled worker's Pi to exit")
    resumed_at = time.time()
    resume = parent.subagent(operation="resume", task_id=worker.task_id,
                             message="RESUME_TOKEN continue the task.")
    if resume.is_error:
        raise Violation(f"resume failed: {resume.text[:400]}")
    agent.wait_mark("resumed", timeout=120)
    new_pid = agent.requests[-1].pid
    if new_pid == pid or not pid_alive(new_pid):
        raise Violation("resume did not start a new worker process")
    job = resume.find("job_id") or worker.job_id
    attempt = (children(resume) or [{}])[0].get("child_id")
    completion_wake(parent, job, "resumed completion", since=resumed_at, child_id=attempt)
    reap = parent.subagent(operation="reap", job_id=job)
    if reap.is_error:
        raise Violation(f"reap after resume failed: {reap.text[:300]}")
    wait_gone(new_pid, 30, "the resumed worker's Pi to exit after reap")
    listed = child_of(parent.subagent(operation="list"), worker.child_id)
    wait_until(lambda: True, 1, "")
    if listed and listed.get("status") in {"running", "launching"}:
        raise Violation(f"list shows a reaped task as {listed['status']}")
