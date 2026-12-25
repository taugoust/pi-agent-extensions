"""Parallel and chain launches: every child runs, every result is readable, the group reaps."""

import time

from e2e import Outcome, Violation, completion_wake, launch_many, wait_gone, worker_pid


def run(world, args):
    parent = world.start_parent()
    for channel in ("p1", "p2", "p3"):
        world.agent(channel).play([Outcome(summary=f"{channel} finished")])
    since = time.time()
    workers = launch_many(parent, ["p1", "p2", "p3"], mode="tasks")
    pids = [worker_pid(world, w) for w in workers]
    for worker in workers:
        completion_wake(parent, worker.job_id, f"{worker.channel} completion", since=since,
                        timeout=120, child_id=worker.child_id)
    for worker in workers:
        result = parent.subagent(operation="result", child_id=worker.child_id)
        if result.is_error or worker.channel not in result.text + str(result.details):
            raise Violation(f"result of {worker.channel} is missing: {result!r}")
    reap = parent.subagent(operation="reap", job_id=workers[0].job_id)
    if reap.is_error:
        raise Violation(f"group reap failed: {reap.text[:300]}")
    for pid in pids:
        wait_gone(pid, 30, "a reaped parallel worker's Pi to exit")

    # A chain runs its steps one after another.
    for channel in ("c1", "c2"):
        world.agent(channel).play([Outcome(summary=f"{channel} finished")])
    since = time.time()
    chain = launch_many(parent, ["c1", "c2"], mode="chain")
    for worker in chain:
        completion_wake(parent, worker.job_id, f"{worker.channel} completion", since=since,
                        timeout=150, child_id=worker.child_id)
    first, second = world.agent("c1"), world.agent("c2")
    if not second.requests or not first.requests or second.requests[0].at < first.requests[-1].at:
        raise Violation("the second chain step started before the first one finished")
    if parent.subagent(operation="reap", job_id=chain[0].job_id).is_error:
        raise Violation("chain reap failed")
