"""request_guidance and notify_parent round trips between a worker and its parent."""

import re
import threading
import time

from e2e import Hold, Outcome, Tool, Violation, completion_wake, launch, wait_until


def run(world, args):
    parent = world.start_parent()
    noted = threading.Event()
    answers = {}

    def answered(result):
        answers["text"] = result.text
        return result.ok and "ANSWER_TOKEN" in result.text

    agent = world.agent("w1").play([
        Tool("notify_parent", {"message": "ROUTINE_NOTE nothing urgent"}, check=lambda r: r.ok,
             mark="noted"),
        Hold(noted, mark="holding"),
        Tool("notify_parent", {"message": "WAKE_NOTE please look", "wake_parent": True},
             check=lambda r: r.ok, mark="woke"),
        Tool("request_guidance", {"prompt": "QUESTION_TOKEN which option?"}, check=answered,
             deadline=180, mark="answered"),
        Outcome(),
    ])
    since = time.time()
    worker = launch(parent, "w1")
    parent.end_turn()
    agent.wait_mark("holding")
    # A routine note does not wake the parent.
    time.sleep(10)
    if parent.pending is not None or parent._load(parent.seen + 1):
        early = parent.wait_turn(1)
        if any("ROUTINE_NOTE" in m.text for m in early.messages):
            raise Violation("a routine notify_parent note woke the parent")
    # It is recorded in the parent's session, where the user sees it.
    wait_until(lambda: world.parent_session_has("ROUTINE_NOTE"), 30,
               "the routine note in the parent's session")
    noted.set()
    parent.wait_wake(lambda m: m.role == "user" and "WAKE_NOTE" in m.text, "the wake_parent note",
                     since=since)
    question = parent.wait_wake(lambda m: m.role == "user" and "QUESTION_TOKEN" in m.text,
                                "the guidance request", since=since)
    listing = parent.call("guidance", {"operation": "list"})
    if listing.is_error or "QUESTION_TOKEN" not in listing.text:
        raise Violation(f"guidance list misses the question: {listing!r}")
    found = re.search(r"guidance-[0-9a-f]{24}", listing.text) or re.search(
        r"guidance-[0-9a-f]{24}", question.text)
    if not found:
        raise Violation("no guidance handle was offered")
    reply = parent.call("guidance", {"operation": "reply", "handle": found.group(0),
                                     "replyId": "e2e-1",
                                     "guidance": "ANSWER_TOKEN take option A."})
    if reply.is_error:
        raise Violation(f"guidance reply failed: {reply.text[:300]}")
    agent.wait_mark("answered", timeout=60)
    completion_wake(parent, worker.job_id, since=since)
