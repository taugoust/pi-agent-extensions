"""A deploy switches real bundles A to B. Reloaded idle workers must execute B's passive marker,
and a coordinator in goal_wait must keep its running child and receive that child's completion.
"""

import re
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
        holder["worker"] = launch(agent, "running", worktree=False)

    def reap_child(agent):
        try:
            world.wait_reload(running_pid, released_at, 60, "the leaf to reload when idle")
        except Violation:
            world.soft("#925. The finished leaf did not reload automatically")
            at = time.time()
            world.type(running_pane, "/reload")
            world.wait_reload(running_pid, at, 60, "the leaf's explicit reload")
        marker(world, running_pid, "B", soft=True)
        wait_until(running_socket.exists, 15, "the reloaded leaf's control socket")
        result = agent.subagent(operation="reap", job_id=holder["worker"].job_id)
        if result.is_error:
            raise Violation(f"the completed child could not be reaped. {result.text[:300]}")
        agent.mark("reaped")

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
    running_ready_at = world.ready()[running_pid]["at"]
    running_manifest = read_json(Path(running.requests[-1].raw["manifest"]))
    running_pane = running_manifest["placement"]["paneId"]
    running_socket = Path(running_manifest["controlSocket"])
    marker(world, coordinator_pid, "A")
    marker(world, running_pid, "A")
    parent.end_turn()

    since = time.time()
    world.deploy()
    world.wait_reload(world.parent_pid, since, 90, "the parent to reload after deploy", idle=parent)
    deployed = Path("/home/alice/.pi/agent/extensions/subagent/tui-worker-extension.ts")
    installed = deployed.read_text().rsplit("e2eWriteBundleMarker(", 1)[-1]
    revision = re.search(r'revision:\s*"([AB])"', installed)
    if not revision or revision.group(1) != "B":
        raise Violation("the deploy did not switch the stable worker path to bundle B")
    world.trace("bundle-link", path=str(deployed.resolve()), revision=revision.group(1))
    for pid, pane in [(idle_pid, idle_pane), (coordinator_pid, coordinator_pane)]:
        try:
            world.wait_reload(pid, since, 60, "the idle worker's automatic reload")
        except Violation:
            world.soft(f"#925. Idle worker {pid} did not reload automatically")
            at = time.time()
            world.type(pane, "/reload")
            world.wait_reload(pid, at, 60, "the idle worker's explicit reload")
        marker(world, pid, "B", soft=True)
    if world.ready().get(running_pid, {}).get("at") != running_ready_at:
        raise Violation("the deploy reloaded the leaf while its original turn was still running")

    state = goal_status(parent, goal_id)
    if (state.get("status") != "active"
            or (state.get("child") or {}).get("childId") != child["childId"]):
        raise Violation("the coordinator lost its active Goal across reload")
    status = parent.subagent(operation="status", job_id=holder["worker"].job_id)
    observed = child_of(status, holder["worker"].child_id) or {}
    if status.is_error or observed.get("status") != "running":
        raise Violation(f"the coordinator's running child did not survive reload. {status!r}")
    released_at = time.time()
    release.set()
    coordinator.wait_mark("woken", timeout=60)
    coordinator.wait_mark("reaped", timeout=240)
    coordinator.wait_mark("completed", timeout=60)
    completion_wake(parent, coordinator_worker.job_id, since=released_at)
    wait_goal(parent, goal_id, lambda goal: goal.get("status") in {"complete", "completed"},
              "the Goal to complete after reload")
