"""A bursty job sends one stall notice to its owner and parent. A stall notice queued behind an
active turn is discarded when that job is cancelled. Uses real five-minute quiet periods.
"""

import os
import shlex
import time

from e2e import (Await, Outcome, Text, Tool, Violation, child_of, job_notice, launch,
                 session_entries, wait_until)

ISSUE = "#915 #918"


def quiet_job(world, name):
    fifo = world.root / f"{name}.fifo"
    os.mkfifo(fifo)
    command = (f"exec 3<> {shlex.quote(str(fifo))}; echo STALL_JOB_READY; "
               'while IFS= read -r line <&3; do '
               '[ "$line" = done ] && break; printf "%s\\n" "$line"; done; echo STALL_JOB_DONE')
    return command, fifo


def stalled(message, job):
    return any(item.get("kind") == "notification" and item.get("job_id") == job
               and item.get("state") == "stalled" for item in message.notices)


def parent_stalled(message, child):
    return any(item.get("child_id") == child
               and item.get("state") == "waiting-on-stalled-jobs" for item in message.notices)


def drain(agent):
    agent.end_turn()
    while agent._load(agent.seen + 1):
        agent.next_request(2, "queued notices")
        agent.end_turn()


def run(world, args):
    parent = world.start_parent()
    command, burst = quiet_job(world, "bursty")
    holder = {}

    def remember(result):
        holder["job"] = result.find("job_id") or result.find("id")
        return result.ok and bool(holder["job"])

    owner = world.agent("owner").play([
        Tool("background_job", {"action": "start", "command": command},
             check=remember, mark="job"),
        Outcome(),
        Await(lambda m: stalled(m, holder["job"]), "the first stall", timeout=420, mark="stall"),
        Text("Still waiting for the job."),
    ], then="stop")
    worker = launch(parent, "owner")
    owner.wait_mark("job")
    # This second worker keeps its model turn open, so its stall notice is queued, not delivered.
    queued = world.agent("queued")
    launch(parent, "queued")
    second_command, _ = quiet_job(world, "queued")
    result = queued.call("background_job", {"action": "start", "command": second_command})
    second = result.find("job_id") or result.find("id")
    if result.is_error or not second:
        raise Violation(f"the second job failed to start: {result!r}")

    parent.wait_wake(lambda m: parent_stalled(m, worker.child_id),
                      "the parent's first stalled-jobs wake", timeout=420)
    owner.wait_mark("stall", timeout=60)
    owner.join(timeout=30)

    def queued_stall():
        return any(entry.get("customType") == "harness-state-receipt"
                   and entry.get("data", {}).get("state") in {"queued", "dispatching"}
                   and entry.get("data", {}).get("update", {}).get("job_id") == second
                   and entry.get("data", {}).get("update", {}).get("state") == "stalled"
                   for entry in session_entries(queued.session_file()))

    wait_until(queued_stall, 60, "the second job's queued stall receipt", every=1)
    cancel = queued.call("background_job", {"action": "cancel", "job_id": second})
    if cancel.is_error or cancel.find("status") != "cancelled":
        raise Violation(f"the second job was not cancelled: {cancel!r}")
    queued.end_turn()
    try:
        queued.next_request(5, "notices after cancelling the second job")
    except Violation:
        pass
    if any(stalled(message, second) for message in queued.inbox):
        world.soft("#918. The cancelled job delivered its queued stall notice")
    drain(queued)

    # Output and CPU progress clear the observation, but must not rearm the notification.
    burst.write_text("BURST_TOKEN\n")

    def is_stalled():
        result = parent.subagent(operation="status", job_id=worker.job_id)
        if result.is_error:
            raise Violation(f"status failed: {result!r}")
        child = child_of(result, worker.child_id)
        if child is None:
            raise Violation("the bursty job's owner disappeared")
        return bool(child.get("stalled_jobs"))

    wait_until(lambda: not is_stalled(), 45, "the burst to clear the stall", every=2)
    wait_until(is_stalled, 360, "the second quiet period to become a stall", every=10)
    # Give both notification queues a chance to deliver before counting them.
    parent.end_turn()
    time.sleep(5)
    drain(owner)
    drain(parent)
    owner_count = sum(stalled(message, holder["job"]) for message in owner.inbox)
    parent_count = sum(parent_stalled(message, worker.child_id) for message in parent.inbox)
    if owner_count != 1:
        world.soft(f"#915. The same job delivered {owner_count} stall notices to its owner")
    if parent_count != 1:
        world.soft(f"#915. The same job delivered {parent_count} stalled-jobs wakes to its parent")
    since = time.time()
    burst.write_text("done\n")
    owner.wait_wake(job_notice(holder["job"]), "the bursty job's completion", since=since)
