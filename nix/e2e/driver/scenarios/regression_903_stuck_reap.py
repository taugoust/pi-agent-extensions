"""Resume of a cancelled worker finishes or fails within its deadline while an automatic reap of
the stopped attempt is stuck on a slow Git."""

import time

from e2e import Hang, Violation, launch, log, pid_alive, wait_status, wait_until, worker_pid

ISSUE = "#903"


def run(world, args):
    parent = world.start_parent()
    agent = world.agent("w1").play([Hang()])
    worker = launch(parent, "w1", worktree=True)
    pid = worker_pid(world, worker)
    agent.wait_mark("hang")
    wait_status(parent, worker, {"running"})
    if parent.subagent(operation="cancel", job_id=worker.job_id).is_error:
        raise Violation("cancel failed")
    calls = len(world.git_calls())
    # Every Git call from now on hangs and ignores SIGTERM, like Git on a stuck filesystem.
    world.slow_git(600, unkillable=True)
    parent.end_turn()
    # Once the cancelled Pi is gone, the automatic reap of the stopped attempt checks its
    # worktree with Git and stalls. Revisions that never reap a cancelled worker on their own
    # get the same resume without it.
    try:
        wait_until(lambda: len(world.git_calls()) > calls, 60, "the automatic reap to start")
        log("the automatic reap is stuck in Git", world.git_calls()[-1])
    except Violation:
        log("no automatic reap started, Pi alive:", pid_alive(pid))
    try:
        resume = parent.subagent(operation="resume", task_id=worker.task_id, message="Continue.")
    finally:
        world.slow_git(0)
        __import__("e2e").run("pkill -KILL -f 'sleep 600' || true", check=False)
    if resume.is_error:
        return  # A visible refusal in time is allowed.
