"""A Goal whose start was interrupted after Pi recorded it, but before any coordinator existed,
is startable again after the parent restarts. It is not left blocked."""

import os
import signal
import time

from e2e import Violation, goal_call, goal_status, log, saved_goal, wait_goal, wait_until

ISSUE = "#902 #921"


def run(world, args):
    parent = world.start_parent()
    goal = saved_goal(goal_call(parent, action="create",
                                objective="E2E_DRIVE:g1 Goal whose start is interrupted."))
    goal_id = goal["id"]
    # The coordinator's tmux window opens after the start is recorded. Its launch gate runs no
    # Pi until the launch is committed. Kill the parent the moment the window appears.
    windows = lambda: set(world.tmux("list-windows", "-a", "-F", "#{window_id}").split())  # noqa
    before = windows()
    parent.start_call("goal_manage", {"scope": "saved", "action": "start", "goal_id": goal_id})
    wait_until(lambda: windows() - before, 60, "the coordinator launch to open its window",
               every=0.02)
    os.kill(world.parent_pid, signal.SIGKILL)
    parent.pending = None
    parent = world.start_parent(prompt="E2E_DRIVE:parent The parent was restarted.")
    state = goal_status(parent, goal_id)
    log("AFTER RESTART", state.get("status"), state.get("child"))
    # Pi checks for itself that nothing launched and makes the Goal startable again, or it
    # resumes the start. It does not leave the Goal blocked for the user to clear.
    deadline = time.time() + 90
    while True:
        state = goal_status(parent, goal_id)
        if state.get("status") == "active" and state.get("child"):
            return
        started = goal_call(parent, action="start", goal_id=goal_id)
        if not started.is_error:
            break
        if time.time() > deadline:
            raise Violation(f"the interrupted Goal is stuck {state.get('status')!r}: "
                            f"{started.text[:300]}")
        time.sleep(5)
    wait_goal(parent, goal_id, lambda g: g.get("status") == "active" and g.get("child"), "active")
