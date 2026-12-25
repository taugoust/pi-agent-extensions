"""A worker's own background job wakes the worker when it ends, and the worker's result wakes
the parent."""

import time

from e2e import (Await, Do, Outcome, Text, Tool, Violation, completion_wake, job_gate, job_notice,
                 launch)


def run(world, args):
    parent = world.start_parent()
    command, gate = job_gate(world, "worker")
    holder = {}

    def remember(result):
        holder["job"] = result.find("job_id") or result.find("id")
        return result.ok and holder["job"]

    def read_output(agent):
        out = agent.call("background_job", {"action": "output", "job_id": holder["job"]})
        if out.is_error or "job-worker-done" not in out.text:
            raise Violation(f"the worker cannot read its job output: {out!r}")

    agent = world.agent("w1").play([
        Tool("background_job", {"action": "start", "command": command, "name": "worker job"},
             check=remember, mark="started"),
        Text("Waiting for my job."),
        Await(lambda m: bool(holder.get("job")) and job_notice(holder["job"])(m),
              "the worker's job completion", mark="woken"),
        Do(read_output),
        Outcome(summary="Worker job done."),
    ])
    worker = launch(parent, "w1")
    agent.wait_mark("started")
    time.sleep(3)
    if "woken" in agent.marks:
        raise Violation("the worker was woken before its job ended")
    since = time.time()
    gate.touch()
    agent.wait_mark("woken", timeout=60)
    completion_wake(parent, worker.job_id, since=since, timeout=90)
