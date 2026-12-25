"""Cleanup uses its caller deadline when the read-only capability probe is slow, instead of
refusing a valid reap after a separate one-second probe deadline.
"""

from e2e import (Outcome, SocketHijack, Text, Violation, completion_wake, launch, runtime_of)

ISSUE = "#934"


def run(world, args):
    parent = world.start_parent()
    agent = world.agent("w1").play([Outcome(), Text("Finished the cleanup fixture.")])
    worker = launch(parent, "w1")
    completion_wake(parent, worker.job_id, child_id=worker.child_id)
    agent.join()
    runtime = runtime_of(parent, worker)
    with SocketHijack(runtime["controlSocket"], "capabilities", delay=3) as proxy:
        result = parent.subagent(operation="reap", job_id=worker.job_id)
    if not proxy.delayed:
        raise Violation("the cleanup capability delay was not injected")
    if result.is_error:
        raise Violation(f"cleanup refused before its caller deadline. {result.text[:300]}")
