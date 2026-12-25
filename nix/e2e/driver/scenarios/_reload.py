"""Shared body of the reload-on-deploy scenarios."""

import re
import time

from e2e import (Await, Do, Outcome, Text, Tool, Violation, completion_wake, job_gate, job_notice,
                 launch, runtime_of, worker_pid)


def reload_mid_run(world, parent_first: bool, parent: bool = True, worker: bool = True):
    reload_parent_too, reload_worker_too = parent, worker
    parent = world.start_parent()
    command, gate = job_gate(world, "reload")
    holder = {}

    def remember(result):
        holder["job"] = result.find("job_id") or result.find("id")
        return result.ok and bool(holder["job"])

    def answered(result):
        return result.ok and "RELOAD_ANSWER" in result.text

    agent = world.agent("w1").play([
        Tool("background_job", {"action": "start", "command": command, "name": "reload job"},
             check=remember),
        Text("Waiting for my job."),
        Await(lambda m: bool(holder.get("job")) and job_notice(holder["job"])(m),
              "the job completion after both reloads", timeout=120, mark="woken"),
        Tool("request_guidance", {"prompt": "RELOAD_QUESTION still there?"}, check=answered,
             deadline=180, mark="answered"),
        Outcome(),
    ])
    worker = launch(parent, "w1")
    worker_pi = worker_pid(world, worker)
    pane = runtime_of(parent, worker)["placement"]["paneId"]
    time.sleep(2)
    parent.end_turn()

    def reload_parent():
        since = time.time()
        world.deploy()
        # reload-on-deploy reloads the idle parent by itself.
        world.wait_reload(world.parent_pid, since, 90, "the parent to reload after the deploy",
                          idle=parent)

    def reload_worker():
        since = time.time()
        # A worker only shows a restart notice. A person reloads it.
        world.type(pane, "/reload")
        world.wait_reload(worker_pi, since, 60, "the worker to reload")

    steps = [reload_parent, reload_worker] if parent_first else [reload_worker, reload_parent]
    for step in steps:
        if (step is reload_parent and reload_parent_too) or (step is reload_worker
                                                             and reload_worker_too):
            step()
    from e2e import log, run as sh
    log("job unit before the gate:", sh(["systemctl", "--user", "show", "-p", "ActiveState",
                                         "--value", f"pi-job-{holder['job']}.service"],
                                        check=False).strip())
    since = time.time()
    gate.touch()
    agent.wait_mark("woken", timeout=120)
    question = parent.wait_wake(lambda m: m.role == "user" and "RELOAD_QUESTION" in m.text,
                                "the guidance request after the reloads", since=since,
                                timeout=120)
    handle = re.search(r"guidance-[0-9a-f]{24}", question.text)
    if not handle:
        listing = parent.call("guidance", {"operation": "list"})
        handle = re.search(r"guidance-[0-9a-f]{24}", listing.text)
    if not handle:
        raise Violation("no guidance handle after the reloads")
    reply = parent.call("guidance", {"operation": "reply", "handle": handle.group(0),
                                     "replyId": "reload-1", "guidance": "RELOAD_ANSWER yes."})
    if reply.is_error:
        raise Violation(f"guidance reply after the reloads failed: {reply.text[:300]}")
    agent.wait_mark("answered", timeout=60)
    completion_wake(parent, worker.job_id, since=since, timeout=90)
    result = parent.subagent(operation="result", job_id=worker.job_id)
    if result.is_error:
        raise Violation(f"result after the reloads failed: {result.text[:300]}")
