"""A worker whose run ends in a model error wakes its parent as failed, with the error, even
when the worker's control socket does not answer."""

import threading
import time

from e2e import (Do, Hold, ProviderError, SocketHijack, Violation, launch, runtime_of,
                 subagent_notice)

ISSUE = "#895"
ERROR = "Codex error: Request blocked."


def run(world, args):
    parent = world.start_parent()
    ready = threading.Event()
    holder = {}
    agent = world.agent("w1").play([
        Hold(ready, mark="up"),
        # The parent's refresh can't reach the worker from now on.
        Do(lambda a: holder["hijack"].__enter__()),
        ProviderError(ERROR),
    ])
    worker = launch(parent, "w1")
    agent.wait_mark("up")
    holder["hijack"] = SocketHijack(runtime_of(parent, worker)["controlSocket"], "silent")
    parent.end_turn()
    since = time.time()
    ready.set()
    try:
        agent.wait_mark("error")
        wake = parent.wait_wake(subagent_notice(worker.job_id, worker.child_id), "the failure wake",
                                since=since)
        notice = next(item for item in wake.notices if item.get("job_id") == worker.job_id)
        if notice.get("state") != "failed":
            raise Violation(f"the errored worker was reported as {notice.get('state')}")
        if "Request blocked" not in wake.text:
            raise Violation("the failure wake does not carry the provider's error")
    finally:
        if "hijack" in holder and holder["hijack"].server:
            holder["hijack"].__exit__(None, None, None)
