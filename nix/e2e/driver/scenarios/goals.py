"""Saved Goals: create, start, pause, resume, blocked, complete and clear through goal_manage."""

import json
import time

from e2e import (Await, Do, Tool, Violation, goal_call, goal_wait_step, log, saved_goal, wait_goal)


ISSUE = "#916"


def said(token):
    return lambda m: m.role == "user" and token in m.text


def resume(world, parent, goal_id, what):
    """Resuming a paused or blocked Goal resumes its coordinator."""
    resumed = goal_call(parent, action="resume", goal_id=goal_id)
    if resumed.is_error:
        world.soft(f"resume of a {what} Goal was refused: {resumed.text[:300]}")
        for _ in range(12):
            time.sleep(10)
            resumed = goal_call(parent, action="resume", goal_id=goal_id)
            if not resumed.is_error:
                break
        else:
            raise Violation(f"resume of a {what} Goal never succeeded: {resumed.text[:300]}")
    return wait_goal(parent, goal_id, lambda g: g.get("status") == "active", f"active after {what}")


def run(world, args):
    parent = world.start_parent()
    created = goal_call(parent, action="create",
                        objective="E2E_DRIVE:g1 Scripted coordinator goal.")
    goal = saved_goal(created)
    goal_id = goal.get("id")
    if created.is_error or not goal_id or goal.get("status") != "paused" or goal.get("child"):
        raise Violation(f"a created saved Goal must be paused without a coordinator: {created!r}")
    coordinator = world.agent("g1").play([
        goal_wait_step("Waiting for the parent."),
        Do(lambda agent: agent.mark("ready")),
        Await(said("GO_ON_ONE"), "the first go-on prompt", timeout=300, mark="one"),
        Tool("goal_blocked", {"reason": "Scripted external blocker.",
                              "evidence": "Three scripted turns hit the same blocker.",
                              "repeated_turns": 3}, check=lambda r: r.ok, mark="blocked"),
        Await(said("GO_ON_TWO"), "the second go-on prompt", timeout=300, mark="two"),
        Tool("goal_complete", {"summary": "Scripted coordinator finished the goal."},
             check=lambda r: r.ok, mark="completed"),
    ])
    started = goal_call(parent, action="start", goal_id=goal_id)
    if started.is_error:
        raise Violation(f"start failed: {started.text[:300]}")
    wait_goal(parent, goal_id, lambda g: g.get("status") == "active" and g.get("child"), "active")
    coordinator.wait_mark("ready")
    paused = goal_call(parent, action="pause", goal_id=goal_id)
    if paused.is_error:
        raise Violation(f"pause failed: {paused.text[:300]}")
    wait_goal(parent, goal_id, lambda g: g.get("status") == "paused", "paused")
    state = resume(world, parent, goal_id, "paused")
    prompt = parent.subagent(operation="prompt", child_id=state["child"]["childId"],
                             message="GO_ON_ONE report the blocker.")
    if prompt.is_error:
        raise Violation(f"prompting the coordinator failed: {prompt.text[:300]}")
    coordinator.wait_mark("blocked", timeout=180)
    blocked = wait_goal(parent, goal_id, lambda g: g.get("status") == "blocked", "blocked")
    log("BLOCKED STATE", json.dumps(blocked)[:800])
    state = resume(world, parent, goal_id, "blocked")
    prompt = parent.subagent(operation="prompt", child_id=state["child"]["childId"],
                             message="GO_ON_TWO finish the goal.")
    if prompt.is_error:
        raise Violation(f"prompting the coordinator failed: {prompt.text[:300]}")
    coordinator.wait_mark("completed", timeout=180)
    done = wait_goal(parent, goal_id, lambda g: g.get("status") in {"complete", "completed"},
                     "complete", timeout=120)
    log("DONE STATE", json.dumps(done)[:800])

    second = saved_goal(goal_call(parent, action="create", objective="Goal to clear."))
    cleared = goal_call(parent, action="clear", goal_id=second.get("id"))
    if cleared.is_error:
        raise Violation(f"clear of a paused Goal failed: {cleared.text[:300]}")
    listing = goal_call(parent, action="list")
    rows = [g for g in (listing.get("savedGoals", "goals") or []) if g.get("id") == second["id"]]
    if any(g.get("status") != "cleared" for g in rows):
        raise Violation(f"a cleared Goal is listed as {rows[0].get('status')}")
    if goal_call(parent, action="start", goal_id=second["id"]).ok:
        raise Violation("a cleared Goal could be started")
