"""A prompt whose worker reply is lost after the transport receipt is reported as it really
went. Delivered prompts are reported delivered, prompts reported as failed did not arrive, and
none arrives twice."""

import threading
import time

from e2e import Await, Hold, Outcome, SocketHijack, Tool, Violation, launch, runtime_of

ISSUE = "#899"


def lost_reply(world, parent, channel, mode):
    token = f"LOST_PROMPT_{mode.upper()}"
    release = threading.Event()
    agent = world.agent(channel).play([
        Hold(release, mark="up"),
        Tool("bash", {"command": "true"}),
        Await(lambda m: m.role == "user" and token in m.text, "the prompt", timeout=90,
              mark="delivered"),
        Outcome(),
    ])
    worker = launch(parent, channel)
    agent.wait_mark("up")
    socket_path = runtime_of(parent, worker)["controlSocket"]
    with SocketHijack(socket_path, mode) as hijack:
        prompt = parent.subagent(operation="prompt", child_id=worker.child_id,
                                 control_mode="steer", message=f"{token} please read this.")
    if not hijack.dropped:
        raise Violation(f"{mode}: the fault was not injected: no prompt reached the proxy")
    release.set()
    try:
        agent.wait_mark("delivered", timeout=60)
        delivered = True
    except Violation:
        delivered = False
        agent.stop()
    copies = sum(token in m.text for m in agent.inbox)
    if copies > 1:
        raise Violation(f"{mode}: the prompt arrived {copies} times")
    if prompt.ok and not delivered:
        raise Violation(f"{mode}: the prompt was reported as sent but never reached the worker")
    if prompt.is_error and delivered:
        raise Violation(f"{mode}: the prompt reached the worker but was reported as failed "
                        f"({prompt.text[:160]!r}), so the parent would send it again")


def run(world, args):
    parent = world.start_parent()
    # The worker never got the prompt, the parent only saw a receipt.
    lost_reply(world, parent, "w1", "receipt")
    # The worker got the prompt, the parent lost the rest of the reply.
    lost_reply(world, parent, "w2", "drop")
    time.sleep(1)
