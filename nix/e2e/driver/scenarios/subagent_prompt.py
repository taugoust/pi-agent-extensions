"""Prompt a running worker with steer, follow_up and interrupt. Each prompt reaches the worker."""

import threading
import time

from e2e import (Await, Hang, Hold, Outcome, Text, Tool, Violation, completion_wake, launch,
                 wait_status)


def has(token):
    return lambda m: m.role == "user" and token in m.text


def prompt(parent, worker, mode, token):
    result = parent.subagent(operation="prompt", child_id=worker.child_id, control_mode=mode,
                             message=f"{token} sent with {mode}.")
    if result.is_error:
        raise Violation(f"{mode} prompt was refused: {result.text[:300]}")
    return result


def run(world, args):
    parent = world.start_parent()
    first, second = threading.Event(), threading.Event()
    agent = world.agent("w1").play([
        Hold(first, mark="first"),
        Tool("bash", {"command": "true"}),
        Await(has("STEER_TOKEN"), "the steer prompt", mark="steered"),
        Hold(second, mark="second"),
        Text("Turn ends before the follow-up."),
        Await(has("FOLLOW_TOKEN"), "the follow-up prompt", mark="followed"),
        Hang(mark="hang"),
        Await(has("INTERRUPT_TOKEN"), "the interrupt prompt", mark="interrupted"),
        Outcome(),
    ])
    worker = launch(parent, "w1")
    agent.wait_mark("first")
    wait_status(parent, worker, {"running"})
    prompt(parent, worker, "steer", "STEER_TOKEN")
    first.set()
    agent.wait_mark("steered")
    if agent.marks.get("followed"):
        raise Violation("the follow-up arrived early")
    prompt(parent, worker, "follow_up", "FOLLOW_TOKEN")
    time.sleep(2)
    if any("FOLLOW_TOKEN" in m.text for m in agent.inbox):
        raise Violation("follow_up was delivered before the current turn ended")
    second.set()
    agent.wait_mark("followed")
    agent.wait_mark("hang")
    prompt(parent, worker, "interrupt", "INTERRUPT_TOKEN")
    agent.wait_mark("interrupted")
    since = time.time()
    completion_wake(parent, worker.job_id, since=since - 30)
    parent.subagent(operation="reap", job_id=worker.job_id)
