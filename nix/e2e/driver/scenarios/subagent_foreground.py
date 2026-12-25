"""Foreground launch: a headless worker runs while the parent's tool call waits for it."""

from e2e import Outcome, Tool, Violation


def run(world, args):
    parent = world.start_parent()
    worker = world.agent("f1").play([
        Tool("notify_parent", {"message": "Foreground progress"}, check=lambda r: r.ok),
        Outcome(summary="FOREGROUND_DONE"),
    ])
    call = parent.start_call("subagent", {
        "task": "E2E_DRIVE:f1 Foreground worker.", "acceptance": ["Finish"],
        "background": False})
    result = call.wait(120)
    worker.join(30)
    if result.is_error or "FOREGROUND_DONE" not in result.text + str(result.details):
        raise Violation(f"foreground result is missing the worker's summary: {result!r}")
    if world.agent("f1").requests[0].raw.get("manifest") is None:
        raise Violation("the foreground worker is not a managed headless worker")
