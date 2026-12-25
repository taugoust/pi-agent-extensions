"""Worktree launch: the worker runs and commits in its own worktree, reap keeps unmerged work."""

import os
import time

from e2e import (WORK, Outcome, Tool, Violation, completion_wake, launch, run as sh, wait_gone,
                 worker_pid)


def run(world, args):
    parent = world.start_parent()
    commit = ("git -c user.name=W -c user.email=w@example.invalid commit -q --allow-empty "
              "-m e2e-worktree-commit && git rev-parse --show-toplevel")
    world.agent("t1").play([
        Tool("bash", {"command": commit}, check=lambda r: r.ok),
        Outcome(),
    ])
    since = time.time()
    worker = launch(parent, "t1", worktree=True)
    pid = worker_pid(world, worker)
    cwd = os.readlink(f"/proc/{pid}/cwd")
    if os.path.realpath(cwd) == os.path.realpath(WORK):
        raise Violation("the worktree worker runs in the source checkout")
    completion_wake(parent, worker.job_id, since=since)
    bash = next(r for r in world.agent("t1").results if r.tool == "bash")
    if os.path.realpath(bash.text.strip().splitlines()[-1]) == os.path.realpath(WORK):
        raise Violation("the worker committed in the source checkout")
    if "e2e-worktree-commit" in sh(["git", "-C", str(WORK), "log", "--oneline", "main"]):
        raise Violation("the worktree commit landed on main")
    reap = parent.subagent(operation="reap", job_id=worker.job_id, cleanup_worktree=True)
    if reap.is_error:
        raise Violation(f"reap failed: {reap.text[:300]}")
    wait_gone(pid, 30, "the reaped worktree worker to exit")
    branches = sh(["git", "-C", str(WORK), "branch", "--all", "--contains", "HEAD"])
    log = sh(["git", "-C", str(WORK), "log", "--all", "--oneline"])
    if "e2e-worktree-commit" not in log:
        raise Violation(f"reap discarded unmerged worktree work. Branches: {branches}")
