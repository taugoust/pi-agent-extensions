"""An inherited worker still wakes after its parent publishes a new routing revision. If the
wake can't start a turn, the parent is told."""

import time

from e2e import (Await, Do, Text, Violation, job_gate, job_notice, launch, log, runtime_of,
                 tool_call, wait_until, worker_pid)

ISSUE = "#909"
# Needs the accounts and idle-context-warning extensions, see the e2e-routing check.


def run(world, args):
    parent = world.start_parent()
    command, gate = job_gate(world, "routing")
    holder = {}

    def start_job(agent):
        # The reply reports a fuller context, so the idle-context admission applies later.
        request = agent.wait_turn(60, "the worker's first turn")
        agent.reply(request, usage={"input": 20000, "totalTokens": 20001},
                    content=[tool_call("background_job", {"action": "start", "command": command,
                                                          "name": "routing job"})])
        result = agent.next_request(60, "the job start result")
        message = next(m for m in result.messages if m.role == "toolResult")
        holder["job"] = (message.details or {}).get("job_id") or (
            message.details or {}).get("id") or ""
        if message.is_error or not holder["job"]:
            import re
            found = re.search(r"job-[0-9a-f]{24}", message.text)
            holder["job"] = found.group(0) if found else ""
        if not holder["job"]:
            raise Violation(f"the worker's job did not start: {message.text[:300]}")

    agent = world.agent("w1").play([
        Do(start_job),
        Text("Waiting for my job.", usage={"input": 20000, "totalTokens": 20001}),
        Await(lambda m: bool(holder.get("job")) and job_notice(holder["job"])(m),
              "the job completion", timeout=240, mark="woken"),
        Text("Woken."),
    ])
    worker = launch(parent, "w1")
    worker_pi = worker_pid(world, worker)
    pane = runtime_of(parent, worker)["placement"]["paneId"]
    time.sleep(3)
    parent.end_turn()
    # The worker reloads first and caches its parent's current route.
    since = time.time()
    world.type(pane, "/reload")
    world.wait_reload(worker_pi, since, 60, "the worker to reload")
    # Then the parent publishes a new routing revision by switching provider.
    world.type(world.parent_pane, "/model harness-test-b/mock", enters=2)
    wait_until(lambda: "harness-test-b" in world.screen(world.parent_pane), 20,
               "the parent to switch provider")
    # Let the worker sit idle past the idle-context threshold (one minute here).
    time.sleep(75)
    log("worker footer:", world.screen(pane).strip().splitlines()[-1:])
    log("parent footer:", world.screen(world.parent_pane).strip().splitlines()[-1:])
    since = time.time()
    gate.touch()
    deadline = time.time() + 90
    while time.time() < deadline:
        if "woken" in agent.marks:
            return
        # The other allowed outcome is a visible notice to the parent about the blocked wake.
        if parent._load(parent.seen + 1):
            request = parent.next_request(1, "a parent wake")
            if any(m.role == "user" and any(item.get("child_id") == worker.child_id
                                            and item.get("wake_parent")
                                            for item in m.notices)
                   for m in request.messages):
                return
            parent.end_turn()
        time.sleep(0.5)
    raise Violation("the worker's job finished but the worker never woke, and the parent was "
                    "not told")
