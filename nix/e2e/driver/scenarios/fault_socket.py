"""A worker whose control socket is silent or slow never makes a tool call hang."""

import threading
import time

from e2e import (Await, Hold, Outcome, SocketHijack, Tool, completion_wake, launch, runtime_of,
                 wait_status)


def run(world, args):
    parent = world.start_parent()
    release = threading.Event()
    agent = world.agent("w1").play([
        Hold(release, mark="up"),
        Tool("bash", {"command": "true"}),
        Await(lambda m: m.role == "user" and "SOCKET_TOKEN" in m.text, "the prompt", timeout=150,
              mark="prompted"),
        Outcome(),
    ])
    worker = launch(parent, "w1")
    agent.wait_mark("up")
    wait_status(parent, worker, {"running"})
    path = runtime_of(parent, worker)["controlSocket"]
    for mode in ("silent", "slow"):
        with SocketHijack(path, mode, delay=8):
            for args_ in ({"operation": "list"}, {"operation": "tasks"},
                          {"operation": "status", "job_id": worker.job_id},
                          {"operation": "output", "job_id": worker.job_id}):
                parent.subagent(**args_)
            if mode == "slow":
                prompt = parent.subagent(operation="prompt", child_id=worker.child_id,
                                         message="SOCKET_TOKEN through a slow socket.")
    release.set()
    since = time.time()
    if prompt.ok:
        agent.wait_mark("prompted", timeout=120)
        completion_wake(parent, worker.job_id, since=since - 60)
    else:
        world.soft(f"a prompt through a slow socket failed: {prompt.text[:200]}")
