"""Interrupt a saved-Goal start only after its real coordinator has begun a model turn."""

import time
from pathlib import Path

from e2e import (Violation, goal_call, goal_status, pid_alive, read_json, saved_goal, wait_until)


def run_fault(world, restart):
    parent = world.start_parent()
    objective = f"E2E_DRIVE:livegoal {world.name} Continue the interrupted start."
    goal = saved_goal(goal_call(parent, action="create", objective=objective))
    goal_id = goal["id"]
    coordinator = world.agent("livegoal")
    call = parent.start_call("goal_manage", {"scope": "saved", "action": "start",
                                              "goal_id": goal_id})
    wait_until(lambda: coordinator._load(1), 60, "the launched coordinator's first model request",
               every=0.001)
    request = coordinator.next_request(1, "the live coordinator")
    manifest = read_json(Path(request.raw["manifest"]))
    if not pid_alive(request.pid) or manifest["assignedGoal"]["entryId"] != goal_id:
        raise Violation("the interrupted start did not have its live coordinator")
    if parent.session_result(call.call_id) is not None or parent._load(parent.seen + 1):
        raise Violation("the start returned before the interruption could be injected")
    world.trace("fault", action="lost Goal start" if restart else "cancelled Goal caller",
                child_id=manifest["childId"], coordinator_pid=request.pid)
    if restart:
        parent = world.restart_parent()
    else:
        world.tmux("send-keys", "-t", world.parent_pane, "Escape")
        result = call.wait()
        if result.is_error:
            world.soft("#894. Start reported failure after its coordinator had already launched")

    deadline = time.monotonic() + 30
    state = {}
    while True:
        state = goal_status(parent, goal_id)
        child = state.get("child") or {}
        if state.get("status") == "active" and child.get("childId") == manifest["childId"]:
            break
        if time.monotonic() > deadline:
            raise Violation(f"the live start was not linked after interruption. {state!r}")
        time.sleep(1)
    if set(world.worker_pids()) != {request.pid}:
        raise Violation("recovery replaced or duplicated the coordinator that was already running")
    paused = goal_call(parent, action="pause", goal_id=goal_id)
    if paused.is_error:
        raise Violation(f"the recovered coordinator could not be paused. {paused.text[:300]}")
