"""Under CPU saturation and a slow Git, launches, jobs, worktrees and wakes stay within their
deadlines."""

import time

from e2e import Outcome, Tool, Violation, completion_wake, job_gate, job_notice, launch


def run(world, args):
    parent = world.start_parent()
    world.load(workers=8, seconds=240)
    world.slow_git(1)
    try:
        world.agent("w1").play([
            Tool("bash", {"command": "git status --short && echo ok"}, check=lambda r: r.ok),
            Outcome(),
        ])
        since = time.time()
        worker = launch(parent, "w1", worktree=True)
        command, gate = job_gate(world, "load")
        job = parent.call("background_job", {"action": "start", "command": command})
        if job.is_error:
            raise Violation(f"job start under load failed: {job.text[:300]}")
        job_id = job.find("job_id") or job.find("id")
        completion_wake(parent, worker.job_id, since=since, timeout=120)
        gate.touch()
        parent.wait_wake(job_notice(job_id), "the job completion under load", since=since)
        reap = parent.subagent(operation="reap", job_id=worker.job_id)
        if reap.is_error:
            raise Violation(f"reap under load failed: {reap.text[:300]}")
        if not world.git_calls():
            raise Violation("the slow Git fault was not injected")
    finally:
        world.stop_load()
        world.slow_git(0)
