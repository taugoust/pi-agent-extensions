"""An ancestor can prompt a running descendant by its exact child ID. The prompt reaches that
worker, while its completion still wakes its direct owner.
"""

import threading
import time

from e2e import Await, Hold, Outcome, Tool, Violation, completion_wake, launch

ISSUE = "#923"


def run(world, args):
    parent = world.start_parent()
    coordinator = world.agent("coordinator")
    launch(parent, "coordinator")
    release = threading.Event()
    worker = world.agent("w1").play([
        Hold(release, mark="running"),
        Tool("bash", {"command": "true"}),
        Await(lambda m: m.role == "user" and "ANCESTOR_TOKEN" in m.text,
              "the ancestor's prompt", mark="prompted"),
        Outcome(),
    ])
    descendant = launch(coordinator, "w1")
    worker.wait_mark("running")
    since = time.time()
    prompt = parent.subagent(operation="prompt", child_id=descendant.child_id,
                               message="ANCESTOR_TOKEN carry on.", control_mode="steer")
    if prompt.is_error:
        raise Violation(f"the ancestor's exact descendant prompt failed: {prompt.text[:300]}")
    release.set()
    worker.wait_mark("prompted")
    completion_wake(coordinator, descendant.job_id, since=since,
                    child_id=descendant.child_id)
