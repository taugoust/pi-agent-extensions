"""A deploy switches real bundles A to B. Reloaded idle workers must execute B's passive marker,
and a coordinator in goal_wait must keep its running child and receive that child's completion.
"""

import threading
import time
from pathlib import Path

from e2e import (Await, Do, Hold, Outcome, Text, Tool, Violation, Worker, child_of, completion_wake,
                 goal_call, goal_status, goal_wait_step, launch, read_json, runtime_of, saved_goal,
                 subagent_notice, wait_goal, wait_until, worker_pid)

ISSUE = "#925"


def marker(world, pid, revision, soft=False):
    path = Path(f"/home/alice/e2e-worker-bundle-{pid}.json")
    try:
        value = wait_until(lambda: (value := read_json(path))
                           and value.get("revision") == revision and value,
                           15, f"worker {pid} to load bundle {revision}")
    except Violation:
        if not soft:
            raise
        world.soft(f"#925. Worker {pid} kept bundle {(read_json(path) or {}).get('revision')}")
    else:
        world.trace("bundle", **value)


def run(world, args):
    parent = world.start_parent()
    idle = world.agent("idle").play([
        Text("Waiting for a later prompt."),
        Do(lambda agent: agent.mark("idle")),
    ], then="stop")
    idle_worker = launch(parent, "idle")
    idle.wait_mark("idle")
    idle_pid = worker_pid(world, idle_worker)
    idle_pane = runtime_of(parent, idle_worker)["placement"]["paneId"]
    marker(world, idle_pid, "A")

    goal = saved_goal(goal_call(parent, action="create",
                                objective="E2E_DRIVE:coordinator Wait for the running child."))
    goal_id = goal["id"]
    release = threading.Event()
    holder = {}

    def start_child(agent):
        world.agent("running").play([Hold(release, mark="running"), Outcome()])
        holder["worker"] = launch(agent, "running")

    def reap_child(agent):
        result = agent.subagent(operation="reap", job_id=holder["worker"].job_id)
        if result.is_error:
            raise Violation(f"the completed child could not be reaped. {result.text[:300]}")

    coordinator = world.agent("coordinator").play([
        Do(start_child),
        goal_wait_step("Waiting for the running child."),
        Do(lambda agent: agent.mark("waiting")),
        Await(lambda message: subagent_notice(holder["worker"].job_id)(message),
              "the child completion after deploy", timeout=420, mark="woken"),
        Do(reap_child),
        Tool("goal_complete", {"summary": "The child completed after deploy."},
             check=lambda result: result.ok, mark="completed"),
    ])
    started = goal_call(parent, action="start", goal_id=goal_id)
    if started.is_error:
        raise Violation(f"Goal start failed. {started.text[:300]}")
    state = wait_goal(parent, goal_id, lambda goal: goal.get("status") == "active"
                      and goal.get("child"), "an active coordinator")
    child = state["child"]
    coordinator_worker = Worker("coordinator", child["jobId"], child["childId"],
                                 child["taskId"], started)
    coordinator.wait_mark("waiting", timeout=90)
    running = world.agent("running")
    running.wait_mark("running")
    coordinator_pid = worker_pid(world, coordinator_worker)
    coordinator_pane = runtime_of(parent, coordinator_worker)["placement"]["paneId"]
    running_pid = worker_pid(world, holder["worker"])
    marker(world, coordinator_pid, "A")
    marker(world, running_pid, "A")
    parent.end_turn()

    since = time.time()
    world.deploy()
    world.wait_reload(world.parent_pid, since, 90, "the parent to reload after deploy", idle=parent)
    for pid, pane in [(idle_pid, idle_pane), (coordinator_pid, coordinator_pane)]:
        # Main only shows workers a restart notice. The fix reloads them automatically. A manual
        # reload also must follow the newly deployed stable path instead of a captured store path.
        since_reload = time.time()
        world.type(pane, "/reload")
        world.wait_reload(pid, since_reload, 60, "the idle worker to reload")
        marker(world, pid, "B", soft=True)

    state = goal_status(parent, goal_id)
    if (state.get("status") != "active"
            or (state.get("child") or {}).get("childId") != child["childId"]):
        raise Violation("the coordinator lost its active Goal across reload")
    status = parent.subagent(operation="status", job_id=holder["worker"].job_id)
    observed = child_of(status, holder["worker"].child_id) or {}
    if status.is_error or observed.get("status") != "running":
        raise Violation(f"the coordinator's running child did not survive reload. {status!r}")
    since = time.time()
    release.set()
    coordinator.wait_mark("woken", timeout=60)
    coordinator.wait_mark("completed", timeout=60)
    completion_wake(parent, coordinator_worker.job_id, since=since)
    wait_goal(parent, goal_id, lambda goal: goal.get("status") in {"complete", "completed"},
              "the Goal to complete after reload")
