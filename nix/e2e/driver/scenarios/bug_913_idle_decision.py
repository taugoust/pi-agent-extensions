"""An idle decision reaches a worker even when its status snapshot takes longer than two seconds.
The queued job completion then wakes the worker instead of waiting behind a lost decision.
"""

import time

from e2e import (Await, Do, Outcome, SocketHijack, Text, Tool, Violation, job_gate, job_notice,
                 launch, runtime_of, worker_pid)

ISSUE = "#913"


def run(world, args):
    parent = world.start_parent()
    command, gate = job_gate(world, "idle-decision")
    holder = {}

    def remember(result):
        holder["job"] = result.find("job_id") or result.find("id")
        return result.ok and bool(holder["job"])

    agent = world.agent("w1").play([
        Tool("background_job", {"action": "start", "command": command}, check=remember),
        Text("Waiting for the job.", usage={"input": 20000, "totalTokens": 20001}),
        Do(lambda agent: agent.mark("idle")),
        Await(lambda m: job_notice(holder["job"])(m), "the queued completion",
              timeout=240, mark="woken"),
        Outcome(),
    ])
    worker = launch(parent, "w1")
    worker_pid(world, worker)
    runtime = runtime_of(parent, worker)
    agent.wait_mark("idle")
    parent.end_turn()
    # Keep the parent below its own idle threshold while the worker really waits 75 seconds.
    # Otherwise a root UI decision could hold the worker's question before the fault is tested.
    time.sleep(40)
    parent.wait_turn()
    parent.end_turn("The parent is still active.")
    time.sleep(35)
    gate.touch()

    def admission(message):
        return message.role == "user" and any(
            item.get("child_id") == worker.child_id and item.get("admission_control")
            for item in message.notices)

    question = parent.wait_wake(admission, "the worker's idle decision", timeout=60)
    item = next(item for item in question.notices if item.get("admission_control"))
    control = item["admission_control"]
    # The old controller's extra two-second status probe times out before it sends the decision.
    # The fixed controller sends the decision directly. The worker validates the request itself.
    with SocketHijack(runtime["controlSocket"], "status", delay=4):
        result = parent.subagent(operation="idle_decision", child_id=worker.child_id,
                                  worker_epoch=control["worker_epoch"],
                                  request_id=control["request_id"], choice="ignore")
    if result.is_error:
        raise Violation(f"the idle decision was not confirmed. {result.text[:300]}")
    agent.wait_mark("woken", timeout=60)
