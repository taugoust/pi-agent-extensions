"""A SIGSTOPped worker never makes a tool call hang, and a stopped worker can be cancelled."""

import os
import signal
import threading
import time

from e2e import (Await, Hang, Hold, Outcome, Tool, Violation, completion_wake, launch, pid_alive,
                 wait_status, wait_until, worker_pid)


def run(world, args):
    parent = world.start_parent()
    release = threading.Event()
    agent = world.agent("w1").play([
        Hold(release, mark="up"),
        Tool("bash", {"command": "true"}),
        Await(lambda m: m.role == "user" and "STOPPED_TOKEN" in m.text, "the prompt", timeout=120,
              mark="prompted"),
        Outcome(),
    ])
    worker = launch(parent, "w1")
    pid = worker_pid(world, worker)
    agent.wait_mark("up")
    wait_status(parent, worker, {"running"})
    os.kill(pid, signal.SIGSTOP)
    try:
        for args_ in ({"operation": "list"}, {"operation": "status", "job_id": worker.job_id},
                      {"operation": "output", "job_id": worker.job_id}):
            parent.subagent(**args_)
        prompt = parent.subagent(operation="prompt", child_id=worker.child_id,
                                 message="STOPPED_TOKEN after the stop.")
    finally:
        os.kill(pid, signal.SIGCONT)
    release.set()
    since = time.time()
    if prompt.ok:
        agent.wait_mark("prompted", timeout=90)
    else:
        world.soft(f"a prompt to a stopped worker failed: {prompt.text[:200]}")
        agent.stop()
    if prompt.ok:
        completion_wake(parent, worker.job_id, since=since - 120)

    # A stopped worker can still be cancelled. Its Pi goes away or the result says it couldn't.
    world.agent("w2").play([Hang()])
    second = launch(parent, "w2")
    second_pid = worker_pid(world, second)
    world.agent("w2").wait_mark("hang")
    os.kill(second_pid, signal.SIGSTOP)
    try:
        cancel = parent.subagent(operation="cancel", job_id=second.job_id)
    finally:
        if pid_alive(second_pid):
            os.kill(second_pid, signal.SIGCONT)
    if cancel.is_error:
        raise Violation(f"cancel of a stopped worker failed: {cancel.text[:300]}")
    if not cancel.find("processes_still_running"):
        wait_until(lambda: not pid_alive(second_pid), 30, "the cancelled stopped worker to exit")
